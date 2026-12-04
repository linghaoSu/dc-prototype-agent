---
name: od-figma-migration
description: Default reference pipeline for the figma-migration taskKind — figma-extract → token-map → generate → critique.
od:
  scenario: figma-migration
  mode: scenario
---

# od-figma-migration (scenario)

Spec §1 / §10.1 / §21.3.1 / §23.3.3: the canonical figma-migration
flow. The pipeline is sequenced so each stage's output is the next
stage's input — `figma-extract` writes `figma/tree.json`,
`token-map` writes `token-map/colors.json` (etc.), and `generate`
reads both before producing the HTML artifact.

## Default pipeline

```jsonc
{
  "stages": [
    { "id": "extract",  "atoms": ["figma-extract"] },
    { "id": "tokens",   "atoms": ["token-map"] },
    { "id": "generate", "atoms": ["file-write", "live-artifact"] },
    {
      "id": "critique", "atoms": ["critique-theater"],
      "repeat": true,
      "until": "critique.score>=4 || iterations>=3"
    }
  ]
}
```

## File selection

There is no Figma connector: this product cannot authorize against Figma. If
the file cannot be read without authorization, ask the user to attach exported
frames (PNG/SVG) or the file's JSON export instead, and work from those. Never
request a Figma token or other credential in a prompt or project file.

Read the Figma file URL from the project brief or the user's message. If it is
missing, emit one `<question-form>` block with a text field for the Figma file
URL. Use the submitted URL as the `figma-extract` input. This is the host's native
question form; do not request or emit generated OAuth or JSX form surfaces.
