# Design system authoring guide

**Related:** [`architecture.md`](architecture.md) · [`skills-protocol.md`](skills-protocol.md) · [`agent-adapters.md`](agent-adapters.md)

This guide describes the current design-system package consumed by the daemon,
picker, prompt composer, importers, and repository guards. Read it together with
[`design-systems/README.md`](../design-systems/README.md) and the contract notes
in [`design-systems/_schema/AGENTS.md`](../design-systems/_schema/AGENTS.md).

## 1. Package contract

A new design system is a package, not a standalone Markdown file. Its minimum
machine-readable shape is:

```text
design-systems/<slug>/
├── manifest.json  ← discovery metadata and declared package files
├── DESIGN.md      ← canonical design prose for agents
└── tokens.css     ← canonical compiled CSS custom properties
```

All three files are present in the bundled catalog. The daemon retains a
`DESIGN.md`-only discovery path for legacy or user-installed folders, but that is
a compatibility fallback, not the authoring target for new repository content.

The v1 manifest uses fixed canonical file names:

```json
{
  "schemaVersion": "od-design-system-project/v1",
  "id": "acme",
  "name": "Acme",
  "category": "Productivity & SaaS",
  "description": "A concise English catalog summary.",
  "source": {
    "type": "bundled",
    "origin": "OpenDesign curated bundled fixture"
  },
  "files": {
    "design": "DESIGN.md",
    "tokens": "tokens.css"
  }
}
```

- The folder and `manifest.id` must use the same normalized ASCII slug.
- `files.design` is `DESIGN.md`; `files.tokens` is `tokens.css`.
- `name`, `category`, and `description` are the primary catalog copy for a
  packaged system.
- `source` records whether the package is bundled, local, GitHub, or shadcn and
  carries the source-specific provenance fields.
- Every declared path must be safe, relative, and present. The schema in
  [`manifest.schema.ts`](../design-systems/_schema/manifest.schema.ts) is the
  source of truth for allowed keys and values.

### Rich package files

The migrated package profile can also declare:

```text
USAGE.md                     agent-facing read-order and usage guide
components.html              standalone component fixture
components.manifest.json     derived component/token index
design-tokens.json           derived Design Tokens JSON
tailwind-v4.css               derived Tailwind v4 mapping
assets/                       optional static assets
fonts/                        optional webfonts
preview/                      indexed preview pages
source/                       importer evidence and token reports
```

Declare these through the corresponding manifest fields (`usage`,
`files.components`, `componentsManifest`, `files.designTokens`,
`files.tailwind`, `assetsDir`, `fonts`, `preview`, and `sourceFiles`). Do not add
undeclared alternate canonical files.

Once a package opts into the rich profile, the package-quality guard expects a
complete profile: `USAGE.md`; `components.html` plus its derived manifest; and
at least three preview pages covering colors, typography, and spacing. Imported
`hybrid` and `verbatim` packages also have source-evidence requirements enforced
by the manifest guard.

Derived files are caches, not competing sources of truth:

- `components.manifest.json` is regenerated from `components.html` and
  `tokens.css` — except its hand-maintained layer, see below.
- `design-tokens.json` is regenerated from the token-contract report and must
  agree with `tokens.css`.
- `tailwind-v4.css` is regenerated from `tokens.css`.

## 2. Catalog metadata precedence

Packaged systems should put stable display metadata in `manifest.json`. The
daemon resolves catalog fields in this order:

| Field | Precedence |
| --- | --- |
| Title | user `metadata.json` override → `manifest.name` → Markdown H1 → frontmatter `name` → folder id |
| Category | user `metadata.json` override → `manifest.category` → Markdown `> Category:` → frontmatter `category` → `Uncategorized` |
| Summary | non-empty `manifest.description` → first Markdown summary paragraph → frontmatter `description` |
| Surface | user `metadata.json` override → Markdown surface metadata → frontmatter `surface` → `web` |

The H1 and `> Category:` convention therefore remains useful for readable prose
and legacy fallback, but it does not override manifest metadata in a packaged
system. Complete frontmatter color metadata wins over Markdown-derived swatches;
otherwise the daemon uses Markdown swatches and finally any partial frontmatter
row.

## 3. Writing `DESIGN.md`

`DESIGN.md` explains intent, decisions, and usage to an agent. It is not a
fixed nine-section numbered schema. For a migrated package, the quality guard
requires at least seven H2 headings (`## ...`); it does not require
specific numbers, titles, or ordering.

A useful document normally covers at least:

- visual theme and atmosphere;
- color roles and contrast intent;
- typography families, scale, leading, and tracking;
- spacing, layout, and composition;
- components and interaction states;
- motion behavior and reduced-motion handling;
- accessibility expectations;
- concrete anti-patterns.

Use headings that describe the actual system. A source-derived brand may add
sections for provenance, imagery, data visualization, editorial voice, or
platform-specific behavior. Avoid empty headings added only to meet the count.

Keep prose and compiled values synchronized. If `DESIGN.md` names an accent,
type scale, spacing rhythm, or motion duration, the corresponding binding in
`tokens.css` must express the same decision.

## 4. Authoring `tokens.css`

`tokens.css` is the canonical compiled token stylesheet that agents can consume
without translating prose into ad hoc values. Put shared declarations in a
`:root { ... }` block:

```css
:root {
  --bg: #ffffff;
  --fg: #18181b;
  --accent: #625df5;
  --font-display: "Inter", system-ui, sans-serif;
  --font-body: "Inter", system-ui, sans-serif;
}
```

The current token contract lives in
[`packages/contracts/src/design-systems/token-schema.ts`](../packages/contracts/src/design-systems/token-schema.ts)
and is re-exported through `design-systems/_schema/`. The repository guard
checks required A1, A2, and B-slot tokens, default parity, fixture synchronization,
and unknown-token allowlists. A final `tokens.css` must contain every required
shared slot; brand-specific extensions must use the documented extension
allowlist rather than silently inventing cross-brand tokens.

Use semantic variables in component CSS instead of repeating raw colors:

```css
.button-primary {
  background: var(--accent);
  color: var(--accent-on);
}
```

When the system supports a dark variant, override semantic tokens under a
theme selector rather than copying unrelated component rules:

```css
[data-theme="dark"] {
  --bg: #111113;
  --fg: #fafafa;
}
```

## 5. Component fixtures and usage guides

For a rich package, `components.html` is the executable proof that the tokens
compose into real controls and layouts. It should cover at least four component
groups and use declared tokens. The quality guard currently requires at least
10 fixture selectors and 8 referenced tokens. The derived component manifest
must not contain undeclared token references.

### Component libraries: the hand-maintained `libs[]` layer

A design system whose components come from real component libraries (one or
several) declares them once in `components.manifest.json`, by hand, in the
design system's own repository; the entries ship with every `v*` tag like the
rest of the package. Nothing regenerates them.

```json
"libs": [
  { "id": "core",   "name": "dao-style",        "gitlab": "example-org/dao-style",        "docs": "http://192.0.2.100:30000", "llms": "http://192.0.2.100:30000/llms.txt" },
  { "id": "extend", "name": "dao-style-extend", "gitlab": "example-org/dao-style-extend", "docs": "http://192.0.2.100:30001", "llms": "http://192.0.2.100:30001/llms.txt" },
  { "id": "biz",    "name": "dao-style-biz",    "gitlab": "example-org/dao-style-biz",    "docs": "http://192.0.2.100:30003", "llms": "http://192.0.2.100:30003/llms.txt" }
],
"components": [
  { "name": "button", "tag": "dao-button", "lib": "core", "page": "preview/components/core/button.html" }
]
```

- `id` is the first half of `data-od-component="<lib>/<name>"` on every
  generated element; letters, digits, `.`, `_`, `-`.
- `name` is what designers see ("dao-style · 按钮" instead of "core · 按钮") in
  the page's component annotations, the "components on this page" panel, the
  developer handoff and `od page components`.
- `gitlab` is the library's repository: a GitLab URL or `group/project` on the
  instance Design Loom uses. A path is opened with the viewer's own GitLab
  access, read-only (`od gitlab resolve` semantics); `null` or absent when
  unknown.
- `docs` is the documentation site root; `null` or absent when unknown.
- `llms` is the URL of the docs site's `llms.txt` (an LLM-oriented index of the
  docs); `null` or absent when the site publishes none. The handoff and the
  component map pass it to coding agents as `llmsUrl`, and designers see an
  "LLM docs" link next to the docs link.
- Every `components[].lib` must name a declared `id`. (`displayName` and
  `docsUrl` are the earlier spellings of `name` and `docs` and are still read.)

Check the layer where it is written, without a daemon:

```bash
od tools design-systems lint --path ./components.manifest.json
```

It exits 1 for a `components[].lib` that points at an undeclared lib, a
duplicate or malformed `id`, or a `gitlab`/`docs`/`llms` value that is not a
reference/URL; a lib with no `name`, a lib no component uses, or a component
with no `lib` while `libs[]` is declared are warnings. Run it in the design
system repository's CI on each tag.

`USAGE.md` is the agent-facing router. It must contain the H2 sections `Read
Order`, `Design Highlights`, `Do`, and `Avoid`. Keep it concise: direct the agent
to the relevant package files and call out decisions that would otherwise be
easy to miss.

### Re-reading Sketch sources: `od tools sketch`

A design system built from a Sketch file is updated by extracting the new
Sketch file and diffing it against the extraction the system was built from.
Both commands are local and need no daemon; the `.sketch` file itself stays out
of git (see the package contract above). `--file` may be any readable path (for
example a mounted file store): the archive is read entry by entry rather than
loaded whole, and the path is never recorded — a file version is identified by
its sha256, byte size and the `--label` you give it (default: the file name
without `.sketch`; a label may not contain `/` or `\`). The file is hashed and
extracted through one handle, and extraction fails (`file-changed`) if its size
or modification time moved meanwhile. Every zip entry is inflated no further
than its declared size and must match that size and its CRC-32. Peak memory is
about 0.8–1.4 GB for a 250 MB file, dominated by parsing the largest page's
JSON (the DCE6 Symbols page is ~116 MB); run one extraction at a time.

```bash
od tools sketch extract --file <path>/dce6-20261112.sketch --label dce6-20261112 --out source/ [--exclude-symbols "Icon/"] [--json]
od tools sketch diff --from old.sketch-extract.json --to new.sketch-extract.json [--out diff.json] [--json]
```

`extract` writes `<label>.sketch-extract.json` (schema `od-sketch-extract/v1`).
The same input file always gives the same bytes: object keys are sorted, every
array is sorted by `id` (or by value), numbers are rounded to two decimals,
colours are `#rrggbb[aa]`, and there are no timestamps or absolute paths.
Top-level fields:

- `generator {name, version}` — bump `version` when output changes for the same input.
- `file {label, sha256, sizeBytes, documentId, sketchVersion, compatibilityVersion, appVersion}`.
- `filters` — the `--exclude-symbols` families and how many masters they dropped.
  A family matches on `/` boundaries: `Icon` drops `Icon / add`, not `Iconography / …`.
- `pages[] {id, name, index, layerCount, artboardCount, symbolMasterCount}`.
- `symbols[]` — every symbol master, keyed by Sketch `symbolID` (stable across
  renames and saves), with `objectId`, `name`, `page`, `frame {w,h}`, `style`,
  `layout`/`padding` (auto-layout), `overrideProperties[]`, `childSymbolIds[]`
  (nested instances) and `layers[]`, a summary tree: per layer `id`, `class`,
  `name`, `frame {x,y,w,h}`, normalised `style`, `sharedStyleId`, `text`,
  `symbolId` + `overrides[]` for instances, `image`, `radius`, `children`.
- `layerStyles[]`, `textStyles[]` — shared styles `{id, name, style}`.
- `swatches[]` — colour variables `{id, name, color}`; `colorAssets[]` — document colours/gradients.
- `foreign {symbols, layerStyles, textStyles, swatches}` — library references `{id, remoteId, name, library}`.
- `tokens.usedByLayers` and `tokens.defined`, each
  `{colors, fonts, typography, radii, spacing, shadows, images}` with a `count`
  per distinct value: `usedByLayers` is what layers on every page (symbol
  masters included) actually use; `defined` is what shared layer/text styles,
  swatches and colour assets declare. Spacing is auto-layout gaps and paddings.
  Images are referenced by archive path (`images/<sha1>.<ext>`); image bytes
  are never copied.
- `warnings[]` — `{code, kind, id, symbolId?, keys?}` for ids the file repeats
  or leaves empty. Nothing is dropped: two symbols sharing a `symbolID` are
  keyed `<symbolID>@<objectId>`, other repeated or empty ids `<id>#<n>`, and
  the warning lists the keys. Repeated layer ids inside one symbol are warned
  about and that symbol's layers are then diffed by position.

A normalised `style` holds enabled `fills` (colour + `swatchId`, gradient, or
image), `borders`, `shadows`, `innerShadows`, `opacity`, `blur`, corner
`radius`, and `text {font, size, lineHeight, letterSpacing, color, align, …}`.

`diff` (schema `od-sketch-diff/v1`) matches entities by id and reports, for
pages, symbols, layer and text styles, swatches, colour assets and library
references: `added`, `removed`, `renamed` (same id, new name, plus any content
changes) and `changed` (field-level `{path, from, to}`; layers are matched by
layer id, e.g. `layers[<id>].style.fills[0].color`, overrides by override name;
at most 50 per entity, the rest counted in `truncated`). A page's position in
the page list is not diffed. Token values are compared as sets per scope
(`tokens.usedByLayers`, `tokens.defined`: `added`/`removed`); counts are not
diffed. `extractorMismatch` is true when the two extractions came from
different extractor versions, and `warnings.{from,to}` carry each side's id
warnings plus any repeated id the diff itself had to key apart. An extraction
from extractor 1.0 (no `tokens.defined`) is refused; extract the file again.
Without `--json` it prints a text summary limited to `--limit` entries per
section. A symbol's presence in
Sketch is reported as a neutral fact; whether it maps to a code component is
decided elsewhere.

Not extracted yet: vector geometry (path points, boolean operations), the
content of library (foreign) symbol masters, prototyping links, export
presets, slices, layout grids and guides, per-run rich-text attributes (only
the layer's own text style is in the layer tree; every run is counted in
`tokens.usedByLayers`), and overrides resolved to layer names (override names stay as
Sketch's `<layerId>_<property>` keys).

### Provenance: linking components to Sketch symbols

`components.manifest.json` can record where each component came from and how
it exists in code. All fields are optional and belong to the hand-maintained
layer; manifests without them stay valid.

```json
"source": {
  "componentsHtml": "components.html",
  "sketch": { "kind": "sketch", "label": "dce6-20261112", "sha256": "31462ca2…f14f5", "bytes": 244992643, "extractorVersion": "1.1.0" }
},
"libs": [{ "id": "core", "name": "dao-style", "exports": ["dao-button", "dao-input"] }],
"components": [
  { "name": "button", "tag": "dao-button", "lib": "core", "implementation": "dao-style",
    "sketch": { "families": ["Button"], "symbolIds": ["03F8E1F8-…", "…"] } },
  { "name": "chart", "implementation": "design-only", "sketch": { "families": ["Chart"], "symbolIds": ["…"] } }
]
```

- `source.sketch` names the Sketch file the links were made against by
  content only — `label`, lowercase hex `sha256`, `bytes`, the extraction's
  `extractorVersion`, and `extractedAt` only when you pass one. Never a path:
  the file lives in the deployment's file storage.
- `components[].sketch.families` are Sketch symbol-name prefixes (`Button`,
  `Form Elements / Radio`) whose symbols belong to the component;
  `symbolIds` are the Sketch `symbolID`s, which survive renames. Many Sketch
  variants map to one component.
- `components[].implementation` is `dao-style` (the component is `lib`'s
  `export`, or its `tag` when `export` is absent) or `design-only` (no code
  counterpart — allowed, and counted in the lint summary). `libs[].exports`
  optionally lists a library's export names.
- When Sketch and the implemented dao-style code disagree, the code wins; the
  links only say where a component was drawn from.

Propose the links from an extraction, then record them:

```bash
od tools design-systems link-sketch --ds . --extract dce6-20261112.sketch-extract.json [--json]
od tools design-systems link-sketch --ds . --extract dce6-20261112.sketch-extract.json --write
```

Matching is deterministic and conservative:

1. A family a component declares in `sketch.families` is authoritative
   (`declared`, confidence 1). The longest declared prefix wins, so `form` may
   declare `Form Elements` while `radio` declares `Form Elements / Radio`. New
   symbols of a declared family are added on the next run. Declare a family by
   hand to map what no name rule finds (`Dropdown List` → `select`).
2. Every other symbol's first name segment is normalised (Unicode NFKC, lower
   case, leading `01_` numbering and `@state` suffixes dropped, every run of
   characters that are not letters or digits — in any script, so `按钮` works
   — to `-`) and compared with each component's `name` (0.9), `tag` without
   `dao-` or `displayName` (0.85), or either after folding a plural last word
   (0.8: `tabs` → `tab`, `entries` → `entry`, `boxes` → `box`; words ending in
   `ss`, `us`, `is` or `ws` such as `status` or `news` are left alone). A name
   with no letter or digit matches nothing.
3. A family that matches two components at its best confidence is reported as
   `ambiguous` and linked to neither.
4. When nothing matches the first segment, second segments are compared the
   same way (0.1 lower) and listed as `suggestions` only — they are often
   composites (`License / Button`). Accept one by adding it to the
   component's `sketch.families`.
5. A symbol already recorded on one component is never added to another.

The report (`od-ds-link-sketch/v1`) lists `matched` components with each
family's method and confidence, `ambiguous` families, `suggestions`,
`unmatchedFamilies` (candidates for new components, which may be
`design-only`) and `unmatchedComponents`. Every list is sorted. `--write`
records `source.sketch` and the matched `sketch.families` and `symbolIds`, and
never adds or removes a component or drops a recorded id or family; families
you wrote by hand keep their spelling and new ones are appended. A manifest
without a `source` object gets its component links but no `source.sketch` (the
command does not invent `source.componentsHtml`). The file is replaced
atomically (a temp file in the same directory, then a rename) and keeps its
indentation, line endings (CRLF or LF) and trailing newline; it is otherwise
re-serialised as standard JSON, so a hand-formatted manifest (arrays wrapped
on one line, aligned columns) is re-wrapped on the first `--write`. A second
run with the same inputs writes nothing.

`od tools design-systems lint` checks this layer as warnings: a malformed
`source.sketch` (including a `sha256` that is not 64 hex characters, or a
path-like key), one symbol id or family linked to two components, an
`implementation` that is not `dao-style`/`design-only`, and a `dao-style`
component whose `lib` is undeclared, has neither `export` nor `tag`, or whose
export is missing from `libs[].exports`. A `design-only` component needs no
`lib`. With `--extract <file>` it also warns when a recorded symbol id or
declared family is absent from that extraction, and when `source.sketch.sha256`
is not the extracted file's hash. `--json` adds a `provenance` summary (linked
components, symbol ids, `dao-style` / `design-only` / unset counts).

`--strict` makes four of these errors (exit 1): a recorded symbol id the
supplied extraction lacks, a symbol id linked to two components, a `dao-style`
component that does not resolve to a declared lib export, and a malformed
`source.sketch.sha256`. `design-only` components are valid in both modes. Use
`--strict` in the design system repository's CI once the links are backfilled.

Families that are deliberately **not** components — redline annotations,
spec sheets, page mock-ups, login screens — go in a top-level
`sketchIgnoredFamilies` array, `[{ "family": "Spec", "reason": "redline annotations" }]`.
`link-sketch` and `sketch-impact` count their symbols instead of listing them
as unmatched, so an update stops asking about them. A family a component
declares in `sketch.families` still wins. Lint warns when an entry has no
`family` or `reason`, repeats a family, clashes with a component's declared
family, or (with `--extract`) names a family the extraction no longer has.

### Updating the design system from a new Sketch file

The repeatable procedure, end to end:

1. **Store the file.** Upload the new `.sketch` to the deployment's file
   storage under a version label (`dce6-20261112`). It is never committed to
   the design system repository and never referenced by path.
2. **Extract** the new file. The design-system maintainer runs this on a
   machine with the file store mounted (or, once it exists, a daemon-side
   step does it for them) — **not** the agent run: extraction peaks at about
   0.8–1.4 GB, and an agent pod is limited to 2 GiB by default.

   ```bash
   od tools sketch extract --file <new>.sketch --label <new label> --out <scratch>/ --exclude-symbols Icon
   ```

   The previous side is the package's committed digest,
   `source/sketch-index.json` (below), whose sha256 is
   `components.manifest.json` → `source.sketch.sha256`. A package without a
   digest yet (the first update) needs the previous file extracted the same
   way, with the same `--exclude-symbols` filter. Extractions are
   deterministic, so they never go into the repository.
3. **Run the update skill** (`skills/design-system-sketch-update`) in a
   working copy of the design system — a run in the design system's project,
   with the new extraction and the previous extraction or digest named in
   the request. The run keeps its working files (diff, impact, kept and link
   reports) in `${TMPDIR:-/tmp}/od-sketch-update`, which is the run's own
   temporary directory (per run under `uid` isolation, pod-local under
   Kubernetes) and outside the working copy, so none of it can reach the
   package's history.
   The run maps the change (`sketch-impact`, below), decides how unmatched
   Sketch families map to components, updates `tokens.css` and its derived
   files, component specs and previews, regenerates only the affected sample
   pages (样板页), records provenance with `link-sketch --write` and the new
   digest with `od tools sketch index`, writes an `## Unreleased` section as
   the first section of `CHANGELOG.md` (old → Sketch token table included),
   and runs `lint --strict`, fixing what it can from facts and listing the
   rest. It never deletes a component, lib or token, never invents exports,
   tags or symbol ids, and never adds tokens for new Sketch swatches — those
   go under "Needs confirmation". It stops with a summary and a suggested
   version bump; it never publishes.
4. **Review.** Propose the version from the summary (Propose version sheet,
   or `od ds publish <id> --version <x>`). Proposing turns the first section,
   when it is `## Unreleased` or `## [Unreleased]` (after an optional
   introduction under `# Changelog`), into the version's section and uses it
   as the release notes when none are given. The merge request is reviewed like any
   other design system change; the repository's CI (below) runs the strict
   lint on it.
5. **Tag.** Merging the review creates the `v*` tag. Dependent projects see
   "update available" (`od ds updates`, the dependency chip) and upgrade on
   their own schedule (`od ds upgrade`).

When Sketch and the implemented dao-style code disagree, the code wins: the
run keeps the code's value and lists the difference in the changelog. This
is decided per package: when `tokens.css` says its values were measured from
code, every token follows the code, whatever its own comment says.
Sketch families with no code counterpart become `design-only` components.

#### Mapping a Sketch diff onto the package: `sketch-impact`

```bash
od tools design-systems sketch-impact --ds . --diff <scratch>/diff.json [--extract <scratch>/<new label>.sketch-extract.json] [--json]
```

Read-only and deterministic (schema `od-ds-sketch-impact/v1`, every list
sorted). It reports:

- `components[]` — components whose Sketch symbols changed, with `impact`
  `direct` (own symbols added, removed or changed), `nested` (a symbol they
  instance changed; needs `--extract`), `renamed` (names only) or `spec`
  (the `spec` string spells an old colour), and `linkedBy`: `recorded`
  (`sketch.symbolIds`), `family` (a declared `sketch.families` prefix) or
  `name-rule` (the `link-sketch` name rules).
- `valueChanges[]` — every old → new colour, typography (size, line height,
  letter spacing, font), radius, shadow and auto-layout spacing value in the
  diff, with counts, source kinds and up to five entities. `global` is true
  when a swatch, colour asset or shared layer/text style carries it; a change
  inside a single symbol stays with the component that owns the symbol.
- `tokens[]` — `tokens.css` custom properties (one entry per selector block,
  so the light and dark values are separate) whose value equals the old side
  of a global change, with the `candidates` (`exact`, or `loose` for one
  number inside a shadow). Colours are compared after normalising
  `#rgb` / `rgb()` / alpha; typography tokens only match their own property
  (`--text-sm` is a size, `--leading-*` a line height); font families compare
  without weight suffix or spaces (`PingFangSC-Regular` = `"PingFang SC"`).
  `removedFromSketch` marks a colour the old file defined and the new one no
  longer does.
- `pages[]` — root `*.html`/`*.css` (not `tokens.css`) and everything under
  `preview/` that the change reaches. A page uses a component through its
  element (`<dao-button`), `data-od-component`, one of its `selectors`, its
  fixture `data-od-id`, or by being its `page`; it uses a token through
  `var(--x)` directly or in a linked package stylesheet (`<link>`,
  `@import`). `action` is `regenerate` when the page uses a directly changed
  component, declares (pastes) a changed token or hard-codes an old colour
  (`literals`), and `review` when it only reaches a change through `var()` or
  a nested component — it re-renders by itself. `role` is `template` (with
  `templateId`, from `templates[]` or the inferred `preview/app*.html`),
  `component-preview`, `fixture`, `preview` or `stylesheet` (listed only when
  the sheet itself must be edited).
- `unmappedFamilies[]` — families with changed symbols that no component
  owns: counts per change kind, `isNew` when every symbol of the family is new
  (judged on the extraction when supplied), `ambiguousWith` and the
  `link-sketch` `suggestions`. Each needs a decision: map it to a component,
  add a `design-only` component, or add it to `sketchIgnoredFamilies`
  (`ignoredFamilies` then counts it).
- `provenance` — whether `source.sketch` is the diff's old file
  (`matchesFrom`) or already its new one (`matchesTo`); `derivedTokenFiles` —
  `design-tokens.json`, `tailwind-v4.css`, `dao-vars-map.css` when present.

`--extract` must be the extraction the diff was made `--to`.

More inputs and rules:

- `--kept <file>` (`od-ds-sketch-kept/v1`) lists changes the update keeps
  out of the package because the code wins: `{ "all": true }` (a package
  whose `tokens.css` is measured from code — every token follows code),
  `{ "tokens": ["--accent"] }` (by name, every selector block) or
  `{ "values": [{ "from": "#226bdb", "to": "#1f66d1" }] }` (`to` optional). A
  token whose every candidate is kept is kept, and a value change whose every
  token is kept is kept. Tokens report `decision: "kept" | "open"`; a page
  whose only reasons are kept changes is `reviewed-unchanged`, and kept
  tokens are listed in its `keptTokens`.
- **Page marker.** A page names the manifest components it shows with
  `data-od-uses="button,select"` on any element (by convention `<body>`) or
  `<meta name="od-uses" content="button select">`; names may be
  `<lib>/<name>`. Template pages built from plain markup are found this way;
  the update skill adds and maintains the marker on pages it edits.
  `summary.pages.withoutMarker` counts listed pages without one.
- **Common literals.** A colour hard-coded on more than half of the scanned
  HTML pages (`COMMON_LITERAL_SHARE` 0.5, applied from 4 HTML pages) is
  `common`: on its own it makes a page `review`, never `regenerate`.
  Literals are found as `#rrggbb`, `#rgb` and any `rgb()` / `rgba()` that
  normalises to the colour.
- **Local changes.** Token candidates come only from swatches, colour assets
  and shared styles. A token whose value changed only inside single symbols
  is listed with `localCandidates` and no `candidates`; it is never applied to
  pages (`summary.tokensLocalOnly`).
- **What is scanned.** Root `*.html` / `*.css` (not `tokens.css`) always;
  then `preview/` and `system/`, or the directories given with
  `--scan <dir>` (repeatable). `scanned` echoes them.
- **Diff limits.** `summary.truncatedChanges` counts field changes the diff
  truncated (it lists 50 per entity); `symbolsByDigest` says the diff was made
  against a digest, so symbol changes carry no field detail.
- `components[].allSymbolsRemoved` marks a component whose recorded symbols
  are all gone from Sketch. Nothing is removed automatically.
- Paths in the output are relative to `--ds` (`link-sketch --json` likewise).

#### Keeping the previous side: `od tools sketch index`

```bash
od tools sketch index --extract <new label>.sketch-extract.json --out source/sketch-index.json
```

A digest is the extraction with every symbol master reduced to id, name,
page, frame, nested ids and a sha256 of the rest (`contentSha256`); styles,
swatches, colour assets, library references, pages and value sets stay
whole. About 2 MB for the DCE6 file (13 MB extracted). The update run commits
it as `source/sketch-index.json` (`source/` is not part of a published
version), and the next update diffs the new extraction against it. Against a
digest, `od tools sketch diff` reports which symbols changed but not which of
their fields; the new extraction has the details. Keep every stored
`.sketch` version anyway — they are located by the label and sha256 that
`source.sketch` and the changelog record, and re-extracting an old version is
the only way to get field-level detail for it.

#### CI in the design system repository

Run the strict lint on every merge request and on version tags. The daemon
image carries the `od` CLI; pin the same image digest the deployment runs.

Who maintains it: whoever deploys Design Loom bumps
`DESIGN_LOOM_DAEMON_IMAGE` to the digest in the release's
`release/images.env` when the deployment moves, so the lint matches the
deployed rules. The runner needs pull credentials for the registry (a
`DOCKER_AUTH_CONFIG` CI variable with read access to `frontend-ci`), and
registry retention may delete an old digest — a pipeline then fails to pull
until the variable is bumped. There is no smaller image carrying `od` today;
the daemon image is large but its layers are cached on the runner after the
first pull.

```yaml
# .gitlab-ci.yml in the design system repository
variables:
  # The Design Loom daemon image the deployment runs (release/images.env).
  DESIGN_LOOM_DAEMON_IMAGE: ghcr.io/linghaosu/dc-prototype-agent-daemon@sha256:<digest>

design-system:lint:
  image:
    name: $DESIGN_LOOM_DAEMON_IMAGE
    entrypoint: [""]
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_TAG =~ /^v/
  script:
    - node /app/apps/daemon/dist/cli.js tools design-systems lint --path . --strict
```

The extraction is not in the repository, so CI runs the lint without
`--extract`; the update run checks the links against the extraction before
it stops.

## 6. Accessibility

- Verify normal text at 4.5:1 contrast and large text at 3:1 against the actual
  paired background.
- Give every interactive control a visible `:focus-visible` treatment.
- Preserve native semantics and keyboard behavior in component fixtures.
- Do not claim conformance without checking every foreground/background pair
  used by the fixture.
- Scope reduced-motion overrides to the elements and properties that animate.

## 7. Motion and interaction

The repository UI motion convention is a strong ease-out:

```css
:root {
  --ease-standard: cubic-bezier(0.23, 1, 0.32, 1);
  --motion-enter: 200ms;
  --motion-exit: 140ms;
}
```

Use about 200ms for entry and 140ms for exit. Do not use `ease-in` for UI
elements, and do not animate from `scale(0)`; start at `scale(0.9)` or higher
with opacity when scale is appropriate. Continuous data or progress motion may
remain linear. A brand may bind different token values when motion is genuinely
part of its identity, but the behavior must still be accessible and documented.

## 8. Localized catalog copy

English fallback metadata comes from the package. Built-in localized catalog
copy is keyed by design-system id in `apps/web/src/i18n/content.ts` and its
language modules.

The UI ships `en` and `zh-CN` only, so there is one non-English content
bundle: `zh-CN` (`apps/web/src/i18n/content.zh-CN.ts`). When adding or
renaming bundled catalog copy, update the same id in
`ZH_CN_DESIGN_SYSTEM_SUMMARIES` and keep category mappings aligned. The runtime still falls back to the package summary
or category, but that fallback is not a substitute for the repository's full
localized-content coverage.

## 9. Review checklist

- [ ] Folder slug and `manifest.id` match and are normalized.
- [ ] `manifest.json`, `DESIGN.md`, and `tokens.css` are present and consistent.
- [ ] Every declared manifest path exists; source and license provenance are clear.
- [ ] `DESIGN.md` has at least seven substantive H2 sections without relying on a fixed numbered template.
- [ ] `tokens.css` satisfies the shared token schema and agrees with the prose.
- [ ] Rich-package usage, component, preview, and source-evidence files are complete.
- [ ] Derived component, Design Tokens, and Tailwind outputs are regenerated rather than hand-edited.
- [ ] Component fixtures use declared semantic tokens and include keyboard, focus, contrast, and reduced-motion behavior.
- [ ] All 17 direct non-English catalog maps are updated for bundled copy changes.
- [ ] `pnpm guard` and `pnpm typecheck` pass.

The executable guard inventory is owned by [`scripts/guard.ts`](../scripts/guard.ts).
Read it and the scripts it invokes instead of relying on a copied list of checks.
