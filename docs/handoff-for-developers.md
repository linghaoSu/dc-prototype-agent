# Handoff for developers: building a Design Loom design in code

This guide is for the developer (or the coding agent they drive) who receives a
Design Loom project and has to implement it in a real codebase. Everything the
designer produced — pages, the requirement spec, the design-system components
each element is, design tokens, screenshots — is available in three equivalent
ways, all reading the same daemon routes:

| You are… | Use |
| --- | --- |
| A coding agent (Claude Code, Codex, Cursor, …) with MCP | `od mcp` tools `get_handoff`, `get_component_map`, `get_spec`, `get_file` |
| A developer at a terminal, or a CI job | `od handoff bundle <projectId> [--out <dir> \| --json]` |
| A designer sending the work over | Share menu → **开发交付包** (Developer handoff package) — a `.zip` with the same files |

The package speaks in design-system identities — library, component, element,
preview page — never in paths of the design tool's own source. Mapping those
identities onto *your* component library (paths in *your* repository) is the
one decision the handoff leaves to you.

Not to be confused with `od project handoff`, which synthesizes a prompt for
resuming a *conversation* in another model. This guide is about handing the
*design* to the people implementing it.

## What is in the package

| File | What it is | When to read it |
| --- | --- | --- |
| `DESIGN-HANDOFF.md` | The implementation guide: design system, components used (table), design tokens, requirement-spec status, conformance results, screenshots, then the generic coding checklist | First. It is written for an AI coding tool. |
| `DESIGN-MANIFEST.json` | The guide's machine-readable twin (`schema: open-design.design-manifest.v1`) | When a script decides routing, not a person |
| `spec.json` | The requirement spec (`docs/project.spec.json`): flows, screens, state machines, rules, fields, acceptance criteria, open questions | Before implementing any screen; it is the source of truth for behavior |
| `components.json` | Every design-system component the project uses: `lib/name`, designer name, element tag, preview page, docs link, `llms.txt` link (`llmsUrl`), and per page the instance count and `data-od-id`s | When building the component mapping table |
| `handoff.json` | The whole bundle (`DevHandoffBundle`): pages with role, component count, design-conformance summary, bound spec screen and screenshot; libs; components; tokens (parsed) and `tokensCss` (verbatim); spec and its outdated report; `skipped` — pages the handoff could not cover and why | When you want one read instead of four |
| `screenshots/<page>.png` | One capture per page, from the project's Flow view | For visual comparison; stale captures are flagged in `handoff.json`, pages with no capture are listed in `skipped` as `no-screenshot` |
| `src/**` | The project's own pages, stylesheets, scripts and assets at their project paths (`handoff.json` → `sources.files`; anything that could not be read is in `sources.missing`) | Open `src/<entry>.html` in a browser to see the design run; port from these files |

The handoff package carries both the facts and the pixels: `DESIGN-HANDOFF.md`
says "Start from `src/index.html`" and that file is in the zip. Daemon-reserved
trees (`od-flow/`, `od-spec/`, `.od/`, `.git`) never ship, and `vendor/`
third-party files ship only when a page loads them. `od handoff bundle
--no-sources` (or `exportDevHandoffBundle({ includeSources: false })`) writes
the facts only; the guide then names project-relative paths and says the files
are not included. MCP `get_handoff` always returns the facts — read a file with
`get_file`.

The design system's own package, when it is vendored into the project (a
directory whose `components.manifest.json` / `tokens.css` match the project's
design system — matched on content, not on the folder name), is listed under
"Design system reference" (`handoff.json` → `designSystemPackage`): its preview
pages are reference, not product screens, so they are left out of `pages`, the
manifest's `screens`, the entry points, the implementation sequence and the
conformance counts.

The exported project `.zip` (share menu → Download as .zip) carries the same
`DESIGN-HANDOFF.md` / `DESIGN-MANIFEST.json` pair next to the project files at
their own paths.

## How pages name their components

Every element the designer's agent built from a design-system component carries

```html
<button data-od-component="core/button" data-od-id="approve-btn">…</button>
```

`data-od-component` is `<lib>/<name>` — the identity `components.json` is keyed
by. `data-od-id` is the element's stable id inside the page, so a spec field,
a comment, or a conformance issue can point at it. Pages that were built before
annotations existed can be marked after the fact (`od page annotate <projectId>
<file>`, or "Recognize components" in the viewer); the handoff only lists what is
marked, and says so when nothing is: with no marks, the guide's "Design system"
section tells you to run `od page annotate` (or 「识别组件」) and regenerate
instead of printing an empty table. Likewise a project with no requirement spec
gets one line pointing at `od doc spec update`.

## Coding agents over MCP

Register the Design Loom MCP server once into your agent's own config:

```bash
od mcp install claude
```

```bash
od mcp install codex
```

(`od mcp install --help` lists the other agents.) The daemon must be running;
the installed entry then matches the Settings → MCP snippet.

The tools a handoff uses, all read-only:

| Tool | Returns |
| --- | --- |
| `get_handoff` | The bundle without the spec body: `specScreens` lists every screen (id, title, page) and `specOutdated` is included, so you read the screens you need with `get_spec`. `includeSpec: true` inlines the whole spec; `includeTokensCss: false` drops the raw CSS. |
| `get_component_map` | `components.json` as JSON plus a short table in the text. |
| `get_spec` | The requirement spec; `screen` / `section` return a subset, `includeOutdated: true` adds which sections a later page change made stale. |
| `get_file` | One project file (the HTML of a page, `styles.css`, …). |
| `list_files` | The file list. |
| `list_annotations` | Review annotations on the pages with their lifecycle (open / sent / needs review / failed / resolved / verified), every time each was sent to the agent, and the fix version with the version before it (`od comment list|show` read the same `/api/projects/:id/annotations` routes). |

When a library carries `llmsUrl` (in `libs[]`, `components.json`, the
`DESIGN-HANDOFF.md` library lines and the `get_component_map` text), read that
`llms.txt` first: it is the library's LLM-oriented docs index and the fastest
route to the right component API. Fall back to `docsUrl` when it is absent.

The `project` argument is a project id or a name substring; it defaults to the
project the designer has open.

### Claude Code

```
Read the Design Loom handoff for project "订单中心" with get_handoff, then get_spec for
screen.order-list (specScreens in the handoff lists the ids). Build the order list page in our Next.js app:
map each lib/name in the component map onto our components (core/button → <Button>,
core/select → <Select>, core/drawer → <Drawer>), take the fields, rules and acceptance
criteria from the spec, and match screenshots/pages-order-list.png at 1440×900.
Ask before inventing anything the spec leaves open.
```

A typical first turn: the agent calls `get_handoff`, writes a mapping table
from `components` (lib / name / tag → your component), calls `get_spec` per
screen as it implements it, and `get_file` for a page's HTML when a layout
detail is not in the spec.

### Codex

```
Using the open-design MCP server: get_component_map for the active project and
produce a mapping file src/design-system/map.ts (in our repo) that maps every lib/name
to one of our exported components (leave a TODO for the ones marked known: false — they are
not in the design system). Then get_spec with includeOutdated: true and list the
sections marked outdated so we skip them until the designer updates the spec.
```

### Reading the result

- `components[].known === false` means the designer's agent used a component
  the design system does not define. Treat it as a custom element in your
  codebase, not as a missing import.
- `pages[].conformance` (and the `## Design conformance` section) is the
  design-system check the designer saw: `issueCount` > 0 means the page still
  uses colors, spacing or fonts outside the tokens. Implement with the tokens,
  not the stray values.
- `specOutdated.sections` are spec sections the designer changed a page
  without updating. Implement from the page, and ask for the spec to be
  refreshed (`od doc spec update` on the designer's side).
- `pages[].screenshot.status === 'stale'` means the capture predates the
  current page; open the page HTML for the truth.
- `skipped` (and the `## Pages not covered` section) names pages the handoff
  did not scan or could not check — too many pages, a page too large, or one
  the design-system check declined. Read those with `get_file`; nothing about
  them is in the component map or the conformance totals.

## From a terminal

```bash
od handoff bundle <projectId> --out ./handoff
```

Writes the files listed above into `./handoff/` (default `./handoff-<projectId>/`)
and prints a summary; `--no-screenshots` skips the captures and `--no-sources`
skips `src/` (facts only). For a script:

```bash
od handoff bundle <projectId> --json | jq '.components[] | {ref, tag, count}'
```

Inside a Design Loom run the command uses the run's tool token. From a
developer's shell against a single-user daemon it just works; against a
multi-user server a terminal has no browser session, so sign in once with
`od auth login` (it issues the `OD_CONTROL_KEY` later commands send) and pass
`--workspace <id> --workspace-member <id>` for a team project. Exit codes:
`0` ok, `2` usage, `3` project not found, `1` anything else.

URLs in the written `handoff.json` (preview pages, captures that could not be
saved) are absolute to the daemon you read from, so they still open later.

## From the viewer

Share menu → **开发交付包** downloads `<project>-handoff.zip` with the same
layout as `--out`, `src/` included — it is enough on its own for a developer
who does not run the daemon.

## Related

- `docs/design-systems.md` — what a design system package contains (`tokens.css`, `components.html`, `components.manifest.json`, preview pages).
- `od doc spec --help` — the requirement spec the handoff ships (`H4`).
- `od page components|annotate --help` — per-page component annotations (`H2`).
- `od lint` — the design-conformance check behind `pages[].conformance` (`H1`).
