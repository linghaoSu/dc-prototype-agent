---
name: design-system-sketch-update
description: |
  Update a design-system package from a new version of its Sketch file:
  diff the new Sketch extraction against the one the package was built from,
  map what changed onto components, tokens, previews and sample pages,
  decide how new Sketch families map to components, apply only the affected
  edits, record provenance and a changelog entry, lint strictly, and stop
  with a summary for the version review. Never publishes by itself.
triggers:
  - "update design system from sketch"
  - "sketch update"
  - "new sketch version"
  - "refresh design system from sketch"
  - "从 Sketch 更新设计系统"
  - "设计系统更新"
  - "新版 Sketch"
od:
  mode: utility
  category: design-systems
---

# design-system-sketch-update

You update a design-system package (a working copy containing
`components.manifest.json`, `tokens.css`, `components.html` and `preview/`)
from a new version of the Sketch file it was drawn from. The deterministic
work is done by `od` commands; you make the judgement calls they cannot, and
you only touch what the Sketch change reaches.

## Rules

They decide every conflict below.

- **The implemented code wins.** When Sketch and the dao-style component or
  a token value measured from code disagree, keep the code's value and record
  the difference in the changelog under "Sketch differs from code (kept)".
  Sketch is evidence, not authority.
- **Touch only what changed.** Do not reformat, re-measure or "improve"
  anything the reports do not name. Never rewrite a page only to make a
  report line disappear.
- **Never delete.** Do not remove a component, a `libs[]` entry, a token or a
  page. When every Sketch symbol of a component is gone, list it under
  "Needs confirmation" and leave it.
- **Never invent.** Do not make up `libs[].exports`, tags, exports or Sketch
  symbol ids to satisfy the lint. An item you cannot resolve from the package
  and the extraction is reported, not papered over.
- **No new tokens from Sketch.** A swatch or style Sketch added does not
  become a token by itself; list it under "Needs confirmation".
- **Sketch components without code are allowed** as `design-only`
  components (step 3).
- **No Sketch file or extraction in the package.** Never commit a `.sketch`
  file, an extraction, a diff, an impact or kept report. The only Sketch
  artefact the package keeps is the small digest `source/sketch-index.json`
  (step 7). If you find any of the others in the working copy, move them to
  the scratch directory before committing.
- **You do not publish.** You stop with a summary; a person proposes the
  version.

## Running `od`, the scratch directory, and reading output

Inside a Design Loom run call the CLI as `"$OD_NODE_BIN" "$OD_BIN" <args>`
(written `od <args>` below). Every command here is local and needs no
daemon.

Keep every working file in one scratch directory **outside the working
copy**:

```bash
SCRATCH="${TMPDIR:-/tmp}/od-sketch-update"; mkdir -p "$SCRATCH"
```

`$TMPDIR` is the run's own temporary directory; it is not part of the
project, so nothing in it can end up in the package's history.

The reports are large. **Never print a whole report** (no `cat` of a JSON
file, no `--json` to the terminal for the diff). Write reports to files and
read the parts you need, for example:

```bash
jq '.summary' "$SCRATCH/impact.json"
jq '.pages[] | select(.action=="regenerate") | {path, role, components, declaresTokens, literals}' "$SCRATCH/impact.json"
jq '.entities.symbols.changed[] | select(.id=="<symbolId>")' "$SCRATCH/diff.json"
```

Without `jq`, use `"$OD_NODE_BIN" -e` with `JSON.parse(require('fs').readFileSync(...))`
and print only the fields you need.

## Inputs

The request names, as files:

1. the **new** extraction (`od-sketch-extract/v1` JSON);
2. the **previous** extraction **or** the package's digest
   `source/sketch-index.json` — whichever has the sha256 recorded in
   `components.manifest.json` → `source.sketch.sha256`. None on a first run.

Do **not** run `od tools sketch extract` yourself: extracting a Sketch file
needs more memory than a run has. If an extraction you need is missing,
stop and say which file (label and sha256) has to be extracted.

Check that the previous side's `file.sha256` equals `source.sketch.sha256`
(`jq '.file' <file>`). If it does not, say so and stop: the package was
linked against another file and the diff would be wrong.

## Step 1 — Read the package

Read `components.manifest.json` (components, `libs[]`, `templates[]`,
`sketchIgnoredFamilies`, `source.sketch`), the header comment and blocks of
`tokens.css`, `CHANGELOG.md`, and the package's own `SKILL.md` / `README.md`
for how it adds a component preview page. Run the strict lint once and keep
its findings — errors that exist before you start are reported, not hidden:

```bash
od tools design-systems lint --path . --strict --json > "$SCRATCH/lint-before.json"
jq '{ok, errors, warnings}' "$SCRATCH/lint-before.json"
```

**Decide the token policy now.** If `tokens.css` (its header or the
package's docs) says the values were measured or extracted from code — a
component library such as `@dao-style/core` — then **every** token follows
the code, whether or not a line carries its own `/* --dao-… */` comment.
Write `{ "all": true }` to `$SCRATCH/kept.json`. Only when the package does
not tie its tokens to code may tokens follow Sketch; then start with
`{ "tokens": [], "values": [] }` and fill it in step 4.

## Step 2 — Diff and impact

```bash
od tools sketch diff --from <previous> --to <new> --out "$SCRATCH/diff.json" --limit 20
od tools design-systems sketch-impact --ds . --diff "$SCRATCH/diff.json" --extract <new> --kept "$SCRATCH/kept.json" --json > "$SCRATCH/impact.json"
od tools design-systems link-sketch --ds . --extract <new> --json > "$SCRATCH/link.json"
```

The `diff` command prints a short capped summary and writes the full diff to
the file.

- If the diff warns that the extractor versions differ, stop and ask for the
  previous file to be extracted again with the current extractor.
- If the summary says "No differences", report "nothing to update" and stop.
- If the diff was made against the digest, symbol changes carry no field
  detail (`symbolsByDigest`): read the changed symbol in the new extraction
  (`jq '.symbols[] | select(.id=="<id>") | {name, frame, style, layers}'`).
- `summary.truncatedChanges` > 0 means some field changes were cut from the
  diff (50 per entity); look at those symbols in the new extraction too.
- **First run (no previous side):** skip `diff` and `sketch-impact`. Work
  from `link.json`; steps 3 and 5 apply to every family. Compare the
  extraction's `tokens.defined` with `tokens.css` by value and record the
  differences in the changelog only.

`impact.json` (`od-ds-sketch-impact/v1`) is your worklist:

| Field | What it tells you |
|---|---|
| `components[]` | Components whose Sketch symbols changed: `impact` `direct` (own symbols added, removed or changed), `nested` (a symbol it contains changed), `renamed` (names only) or `spec` (its `spec` spells an old colour). `allSymbolsRemoved` → "Needs confirmation". |
| `tokens[]` | `tokens.css` properties (per selector block) whose value is an old Sketch value: `candidates` (old → new from swatches and shared styles), `decision` (`kept` / `open`), `localCandidates` (the same value changed only inside some symbols), `removedFromSketch`. |
| `valueChanges[]` | Every old → new value. `global: true` ones come from swatches or shared styles and drive tokens and pages; `global: false` ones changed inside single symbols. `kept` follows `kept.json`. |
| `pages[]` | `action: "regenerate"` (uses a directly changed component, pastes an open token change, or hard-codes an old value that is not common), `"review"` (reaches an open change only through `var()`, a nested component or a colour used on most pages — it updates by itself; look, do not rewrite), `"reviewed-unchanged"` (every reason is a kept change — leave it, list it). `role`: `template` (样板页, `templateId`), `component-preview`, `fixture`, `preview`, `stylesheet`. `uses` is the page's component marker (step 6). |
| `unmappedFamilies[]` | Sketch families with changes that no component owns — each needs a decision (step 3). `isNew` marks wholly new families. |
| `derivedTokenFiles[]` | Files that must follow any `tokens.css` change. |

Token detection only sees values that Sketch defines as swatches, colour
assets or shared styles. When a component's colours changed but no token is
listed, check `valueChanges[]` with `global: false` and `localCandidates` for
that component's symbols — and treat what you find like any other token
change (code wins).

## Step 3 — Map families to components

For each entry in `unmappedFamilies` (first run: `link.json` →
`unmatchedFamilies` and `ambiguous`), look at `sampleNames` and, if needed,
the family's symbols in the new extraction. Decide one of:

1. **An existing component implements it.** If a dao-style component already
   covers this family by meaning (`Dropdown List` is the `select`
   component), add the family to that component's `sketch.families`. Prefer
   an existing `dao-style` component over a new one. `suggestions` and
   `ambiguousWith` are hints, not decisions.
2. **A new design-only component.** A reusable UI element with no code
   counterpart gets a `components[]` entry:
   `{ "name", "displayName", "implementation": "design-only", "sketch": { "families": ["<family>"], "symbolIds": [] }, "page": "preview/components/<group>/<name>.html", "spec": "<one-line metrics/colours>" }`
   — no `lib`, no `tag`. Name it in kebab case after what it is.
3. **Not a component.** Annotations, redlines, spec sheets, page mock-ups,
   login screens, whole-page layouts: add
   `{ "family": "<family>", "reason": "<why>" }` to the top-level
   `sketchIgnoredFamilies` so later updates stop asking.

A family may split: declare the longer prefix (`Card View / 01_Resource` on
`card`, `Card View / 05_Dashboard` ignored). Never put one family on two
components. If you are unsure, leave the family unmapped and list it under
"Needs confirmation". Then record the links:

```bash
od tools design-systems link-sketch --ds . --extract <new> --json > "$SCRATCH/link.json"   # check .summary and .unmatchedFamilies
od tools design-systems link-sketch --ds . --extract <new> --write --extracted-at <ISO time of this run>
```

`--write` records `source.sketch` and every component's `sketch.symbolIds`;
it never removes a recorded id. For every id the diff lists under a
component's `symbols.removed`, delete that id from the component's
`sketch.symbolIds` (the id, not the component).

## Step 4 — Tokens

- **Package follows code (`kept.json` is `{ "all": true }`):** change no
  token value. Put every `tokens[]` entry with candidates into the changelog
  table with decision "kept (code wins)".
- **Package does not follow code:** for each `tokens[]` entry with `decision:
  "open"`, take the most frequent `exact` candidate unless candidates have
  similar counts — then pick the one whose source (`valueChanges[].refs`)
  names this token's role. A `loose` candidate (shadows) means rewriting only
  the changed number. Change the value in every selector block the token is
  listed for; keep comments, order and formatting. For each change you do
  **not** adopt, add the token name to `kept.json` → `tokens` (or the pair to
  `values`).
- `removedFromSketch` with no candidate: keep the value; "Needs
  confirmation".
- Values Sketch added (new swatches, `tokens.defined` additions in the diff)
  are not added as tokens: list them under "Needs confirmation".
- Apply every value you changed in `tokens.css` to each file in
  `derivedTokenFiles` (`design-tokens.json`, `tailwind-v4.css`,
  `dao-vars-map.css`): same names, same values, nothing else.
- In `components[].spec` strings, replace an old value listed under
  `specLiterals` only when that change is not kept.

Then re-run `sketch-impact` with the updated `kept.json` (same command as in
step 2) so that pages carrying only kept changes become
`reviewed-unchanged`.

Collect a changelog table: token, selector, old value, Sketch value, source
(swatch/style name), decision (updated / kept, code wins / needs
confirmation).

## Step 5 — Components and their previews

For each entry in `components[]`:

- `direct` or `spec`: compare the changed symbols (the diff's `changes[]`, or
  the symbol in the new extraction) with the component's `spec`, its section
  in `components.html` (`fixture`) and its preview page (`page`). Update what
  the change means — sizes, colours, states, new variants from
  `symbols.added`. For a `dao-style` component the code wins: if Sketch
  contradicts how the code renders, keep the code and record the difference.
- `nested`: check its preview; usually nothing to do.
- `renamed`: update names you quote in `spec` only.
- `allSymbolsRemoved`: leave the component; "Needs confirmation".
- New `design-only` components from step 3: create the preview page from the
  package's component template (`preview/components/_template.html` when
  present; follow the package `SKILL.md`), add it to the component index
  page (`preview/components/index.html`) and, if the package has one, a
  section in `components.html`. Use `tokens.css` variables, never raw
  colours.

## Step 6 — Pages, only the affected ones

Work through `pages[]` and nothing else:

- `regenerate`: replace each `literals[]` entry that is not `kept` with the
  new value (prefer the matching `var(--token)` over a new literal), update
  pasted `declaresTokens` values, and adjust the markup of directly changed
  components. For a `template` page (样板页) keep its layout, content and
  `data-od-template-page` marker; change only what the listed components and
  tokens touch. Edit a `stylesheet` entry in place.
- `review`: open it and check it still reads correctly; change it only if
  something is visibly broken.
- `reviewed-unchanged`: do not touch; list it in the changelog.
- A page not in `pages[]` stays byte-identical.

**Page marker.** On every page you edit, keep a `data-od-uses` attribute on
`<body>` listing the manifest component names the page shows, comma
separated (`<body data-od-uses="button,select,table">`). Add it if it is
missing; keep it accurate when you add or remove a component on the page.
This is how later updates find pages that show a component without its
`<dao-…>` element. Do not add the marker to pages you otherwise leave alone.

After editing, re-run `sketch-impact` (step 2 command) and check
`jq '.summary.pages'`: the pages you fixed should no longer be `regenerate`
for the reasons you handled.

## Step 7 — Changelog, digest, hygiene

Write the digest of the new extraction into the package, so the next update
can diff against it without the old Sketch file:

```bash
od tools sketch index --extract <new> --out source/sketch-index.json
```

Add (or extend) an `## Unreleased` section as the first section of
`CHANGELOG.md`. Proposing a version turns it into that version's section and
release notes. Write it for designers and developers:

```markdown
## Unreleased

Sketch: <previous label> → <new label> (sha256 <first 12>…)

### Tokens
| Token | Selector | Old | Sketch | Source | Decision |
|---|---|---|---|---|---|

### Components
- <name>: <what changed, one line> (<n> symbols changed, <n> added)
- New design-only: <name> — <family>

### Sample pages
- regenerated: <templateId> (<path>) — <why>
- reviewed, unchanged: <path>

### Sketch mapping
- <family> → <component> | design-only <component> | ignored (<reason>)

### Sketch differs from code (kept)
- <token or component>: Sketch <value>, code <value>

### Needs confirmation
- <components whose symbols are all gone, new Sketch values, families you were unsure about, unresolved lint findings>
```

Omit empty subsections. Then check the working copy for stray files and
move any you find to `$SCRATCH`:

```bash
find . -path ./node_modules -prune -o \( -name '*.sketch' -o -name '*.sketch-extract.json' -o -name 'diff.json' -o -name 'impact.json' -o -name 'kept.json' -o -name 'link.json' \) -print
```

## Step 8 — Lint

```bash
od tools design-systems lint --path . --extract <new> --strict --json > "$SCRATCH/lint.json"
jq '{ok, errors, warnings, findings: [.findings[] | select(.severity=="error")]}' "$SCRATCH/lint.json"
```

Fix errors you caused or can resolve from facts in the package and the
extraction (a removed symbol id still recorded; one symbol on two
components — keep it on one). Do not invent exports, tags or ids, and do not
switch a component to `design-only` to silence an unresolved `dao-style`
reference unless the package itself shows it has no code. Re-run until
nothing more can be fixed honestly; every remaining finding goes into the
summary.

## Step 9 — Stop and summarise

Do not run `od ds publish` or create a version. End with a summary the
reviewer can paste into the version proposal:

- Sketch versions compared (labels, short sha256) and the diff totals;
- token policy (follows code / follows Sketch) and the token table counts:
  updated, kept, needing confirmation;
- components changed, `design-only` components added, families mapped and
  ignored;
- sample pages regenerated, reviewed and reviewed-unchanged;
- lint result: errors and warnings left, each error listed;
- a suggested version bump: **minor** when components were added or a
  family was mapped to a new component, **patch** when only specs, values,
  previews or pages changed. This run removes and renames nothing, so it
  never asks for **major**; a removal a reviewer decides on later is a major
  change of its own;
- what needs a human: every "Needs confirmation" item.

The person running the update proposes the version (`od ds publish <id>
--version <x>` or the Propose version sheet); after the review merges, the
`v*` tag is created and dependent projects see "update available".
