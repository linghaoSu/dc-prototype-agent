# Vendored: Archify

- Upstream: https://github.com/tt-a1i/archify
- Commit: 0e4949f910a8e390bd3b4933883a4dcabad571be (archify 3.0.1)
- License: MIT (see LICENSE); third-party marks: THIRD_PARTY_NOTICES.md
- Copied: `archify/{bin,renderers,assets,schemas,migrations,brand-marks,references}`,
  `package.json`, `LICENSE`, `THIRD_PARTY_NOTICES.md`. Tests, examples and the
  upstream SKILL.md are not vendored.

Zero runtime dependencies; runs on the Node already present in the daemon and
agent images: `node vendor/archify/bin/archify.mjs render <type> <in.json> <out.html>`.
Do not edit files here; re-vendor from upstream instead.
