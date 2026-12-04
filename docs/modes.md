# Creation surfaces and skill modes

**Current delivery:** [`self-hosted refactor`](../specs/current/design-loom-selfhost-refactor.md) · **Siblings:** [`architecture.md`](architecture.md) · [`skills-protocol.md`](skills-protocol.md) · [`agent-adapters.md`](agent-adapters.md)

Design Loom has two related taxonomies:

- The **New Project UI** exposes six creation tabs: Prototype, Live Artifact,
  Deck, Template, Media, and Other. Media then selects Image, Video, or Audio.
- A `SKILL.md` carries one registry mode: `prototype`, `deck`, `template`,
  `design-system`, `image`, `video`, or `audio`.

They are intentionally not one-to-one. UI tabs describe the workflow a user
starts; skill modes describe how the daemon indexes and routes an instruction
bundle. The source of truth for the UI taxonomy is `CreateTab` and
`MediaSurface` in
[`NewProjectPanel.tsx`](../apps/web/src/components/NewProjectPanel.tsx). The
daemon parser and normalization rules live in
[`skills.ts`](../apps/daemon/src/skills.ts).

| Creation tab | Project metadata | Skill routing | Main distinction |
|---|---|---|---|
| **Prototype** | `kind: prototype` | Default `prototype` skill, replaced by a selected design template | Responsive web, mobile, tablet, or desktop-app interface work |
| **Live Artifact** | `kind: prototype`, `intent: live-artifact` | A live-artifact-capable `prototype` skill | High-fidelity, data-bearing or connector-backed artifact |
| **Deck** | `kind: deck` | Default `deck` skill, replaced by a selected design template | Slide navigation plus presentation export paths |
| **Template** | `kind: template` | A user-saved project template | Starts from a template created through Share rather than the built-in rendering catalogue |
| **Media** | `kind: image`, `video`, or `audio` | Matching media-mode skill | Provider/model, aspect, duration, voice, and prompt-template controls |
| **Other** | `kind: other` | No required skill | Free-form project surface |

## Prototype

Prototype is the general interface-design path. The user chooses one or more
platform targets, fidelity, optional OS-widget or landing-page options, a
design system, and optionally a rendering template from
`/api/design-templates`.

A selected Start from template replaces the tab's default skill as the
project's primary `skillId`. At run time the daemon resolves that id across the
functional-skill and design-template roots and injects the selected template's
`SKILL.md`; it does not automatically compose the default `prototype` skill
with the template. The catalogue/API separation is documented in
[`skills-protocol.md`](skills-protocol.md).

## Live Artifact

Live Artifact is a dedicated UI workflow backed by prototype-shaped project
metadata. It records `intent: live-artifact`, forces high fidelity, prefers the
`live-artifact` skill when present, and exposes connector configuration. Code
that branches on project kind alone must therefore also check the intent.

## Deck

Deck uses `deck` skills and deck-mode design templates. Speaker-note preference
is stored in project metadata. Preview and export behavior belongs to the deck
runtime and the selected template; it is not inferred from a historical list
of default deck names.

## Template

The Template tab lists templates the user previously saved through Share. It
does not use the bundled `design-templates/` catalogue as a fallback. A saved
template may carry its own platform, animation, and design-system choices.

This is distinct from a `SKILL.md` whose registry mode is `template`: registry
modes classify instruction bundles, while the tab represents a user-owned
project-template workflow.

## Media

Media groups three surfaces:

- **Image:** model and aspect ratio, plus an optional image prompt template.
- **Video:** model, aspect ratio, duration, and an optional video prompt
  template. The `hyperframes-html` model pins the HyperFrames skill.
- **Audio:** speech or sound, model, duration, and an optional voice for speech.

Media skill selection matches either the skill's mode or surface. Design-system
selection is hidden because these provider-backed generations use prompt
templates rather than the interface token pipeline.

## Other

Other creates a free-form project with no required skill id. It retains the
general platform and design-system controls and records `kind: other`.

## Design systems are a separate product surface

`design-system` remains a valid skill mode, but Design System is no longer one
of the New Project tabs. Users manage design systems through the dedicated
Design System product surface; project creation selects an active system where
the workflow supports it. Prototype, Deck, Template, and Other can apply a
design system. Live Artifact and Media currently hide that picker in the New
Project panel.

## Document mode and retired execution

Document snapshots, source metadata, and assets remain part of the self-hosted
workflow. A dedicated document authoring mode is tracked in the [current
plan](../specs/current/design-loom-selfhost-refactor.md); the six creation tabs
above describe the current implementation, not completion of that planned mode.

In the current document preview, a Live or Frozen prototype reference offers
**Open current prototype**. The control checks your current access and opens
the referenced page, state, and viewport while keeping the document tab open.
A missing or inaccessible reference shows an error instead of opening a
different state. Navigation is disabled while viewing a historical version or
work line. Opening a reference does not update its saved Frozen image; use
explicit snapshot sync to replace that image.

The local project editor offers **Document**, **Interactive**, and **Flow**
controls above the file tabs. They work without publishing a share. Document
opens the saved business document, including its diagrams and prototype
images; its file picker can open other project documents. If no document
exists, use **Generate project document**. Once the accepted run saves the
document and the file list refreshes, the editor opens it unless you have
chosen another view in the meantime. Existing page specifications are included
even when they predate artifact metadata.
Interactive opens prototype HTML pages and remembers the last page, named
state, and viewport across mode switches. Flow uses the same Archify viewer as
the generated business diagrams, with search, branch focus, pan, and zoom.
One card represents each page and named state; its size selector retains every
original viewport and opens that exact prototype. Long flows fold after six
columns; orthogonal connections route around cards. Saved positions remain
editable, and exported SVGs include their screenshots. **Design Files** remains
available. Automatic screenshots reuse saved captures and run at most once per
24 hours for the current project and access scope in this browser. The latest
authorized capture also starts that cooldown; manual refresh remains available.
Viewing a historical version or a teammate's work line keeps
document generation disabled.

A published document adds its saved PNG references to the share overview.
Visitors can open the approved document or enter a referenced prototype state
when that page and state are available in the published version. An unavailable
state keeps its saved image and has no entry action. The overview stays on its
published version until the visitor explicitly opens an update.

Complete-project sharing has three viewing modes over one approved immutable version:

- **Document:** the saved business description and business flow diagram, with saved prototype screenshots.
- **Interactive:** approved prototype pages, including their declared states and viewports.
- **Flow:** the same Archify viewer over the published snapshots. Viewport variants are grouped by page and state; their exact prototype addresses remain selectable. Edges distinguish observed, inferred, and manual transitions.

The project approval includes the current HTML pages, the business document,
and every current prototype state. Missing documents, missing states, and stale
captures block publication. Capture sync is an explicit author action followed
by fresh review; it does not publish. Removed captured states require an
explicit acknowledgment before leaving the next version. Existing published
versions retain their saved content, images, and graph until the author revokes
the project link.

Open **Share complete project** from Design Files, choose the saved business
document, synchronize missing or stale state images, review the current set,
then publish. Visitors start in Document mode and can switch to Interactive or
Flow, or return to the overview. An update appears only after the visitor opens
it explicitly.

The business-document action uses the existing generation workflow. An accepted
run is queued work; the document is available only after the run saves the
artifact and it appears in the current file list. Generate and Update execute
that turn in Design mode while preserving the stored conversation mode.
Use **Check approval again** in the open dialog to load saved generation
results. This preserves your choices and refreshes the approval, file list,
and state graph. Newly generated files still require explicit approval;
checking does not synchronize screenshots or publish.
Rendered workflow and lifecycle diagrams remain document dependencies and do
not become interactive prototype pages or captured prototype states.
Local component and renderer checks are passing. The current branch includes
the upstream main checked on October 8, 2026, including the successor-run
boundary fix. Complete-project browser acceptance also passed on that rebased
version; the current plan records its separate source and result evidence.
The project link uses a stable `.project` entry. Local browser
acceptance with a saved business document passed all three modes, replacing or
deleting the original entry page, historical content and PNGs, explicit update,
and whole-link revocation. Document navigation, selected screenshot sync,
reload, and read-only historical preview also passed browser acceptance.
Complete-project browser acceptance also passed with real rendered workflow
and lifecycle diagrams embedded in the document, including historical content
after the physical entry moved to a diagram. A scripted real agent subprocess
also passed document saving, two diagram CLI renders, automatic terminal
artifact association, and immutable history checks. Live model content quality
and server deployment remain in progress; the [current plan](../specs/current/design-loom-selfhost-refactor.md)
records the exact verification status.

JSX/TSX product execution, React component preview, and GenUI generation are
retired. Vue remains an independent structured runtime path. Application React
source and historical metadata are retained.

## Maintenance rules

- When a creation tab changes, update `CreateTab`, `TAB_LABEL_KEYS`, metadata
  construction, title/auto-name mappings, analytics target mapping, and this
  document together.
- When a skill mode changes, update the daemon's `SkillMode` parser, contract
  documentation, relevant catalogue entries, and UI filters together.
- Do not describe bundled rendering templates as functional skills. They live
  under `design-templates/` and are listed through `/api/design-templates`;
  functional capabilities live under `skills/` and are listed through
  `/api/skills`.
- Keep user-facing capabilities reachable through both the web UI and `designloom` CLI,
  following the repository-wide dual-track rule in the root `AGENTS.md`.

## Related implementation

- UI creation model:
  [`apps/web/src/components/NewProjectPanel.tsx`](../apps/web/src/components/NewProjectPanel.tsx)
- Skill registry and mode normalization:
  [`apps/daemon/src/skills.ts`](../apps/daemon/src/skills.ts)
- Shared project API contracts:
  [`packages/contracts/src/api/projects.ts`](../packages/contracts/src/api/projects.ts)
- Skill and rendering-template protocol:
  [`docs/skills-protocol.md`](skills-protocol.md)
