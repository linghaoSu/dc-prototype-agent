# Design runtime removal and retained design systems

The structured design runtime has been removed. The project workspace no longer
exposes its panel, component-library tooling, semantic editor, migration, preview,
or handoff entry points. Its CLI subcommand and project HTTP routes are removed.
Project prompts no longer receive a design-generation directive, and completion
no longer produces ODDS certification reports or automatic design repair runs.
Old messages carrying reports remain readable; their reports are ignored.

Design-system catalogue content, `DESIGN.md`, tokens,
`od tools design-systems read` and `od tools design-systems copy-assets` (the
icon font, logos and binding stylesheets written into the project) remain
available. GitLab-backed design systems
(F14h) keep their publish, versions, dependents, connect, and upgrade operations,
including the Settings → Workspace → Design systems panel and `od ds` commands.
Their storage and transitively required internal services remain intact. Storage
continues to follow the [daemon data directory contract](../AGENTS.md#daemon-data-directory-contract).

The generic `validateRunDeliverable` check, OD Next stage mapping, and normal
continuations are unchanged. HTML/CSS/JavaScript prototype previews remain
supported. Historical component sources and snapshots remain data; removing the
runtime does not delete stored project content or design-system versions.

Older structured-runtime plans and acceptance reports are historical records,
not instructions for the current application. See the
[current refactor document](../specs/current/design-loom-selfhost-refactor.md)
for the wider product delivery status.
