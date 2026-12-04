---
name: export-nextjs-handoff
description: Use this plugin to package an accepted HTML artifact as a portable HTML, CSS, and JavaScript handoff. The name is a legacy compatibility identifier.
license: MIT
metadata:
  author: open-design-spec
  version: "0.2.0"
---

# Portable HTML Handoff

Read the accepted HTML artifact, identify its assets and dependencies, and package them under `html-handoff/` using relative URLs. Preserve interactions and accessible markup. Verify the entry opens with its required local assets, then write `handoff-summary.md` with the entry, dependencies, and validation result. Do not generate JSX/TSX or a React/Next.js runtime. Existing project source can be read as input.
