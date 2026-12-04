# Design Loom release notes

Release notes are operator-managed content. Design Loom selects no official landing page or news feed, and it has no updater; with `OD_WHATS_NEW_URL` unset the release-notes card stays disabled.

A source deployment may explicitly configure a release-notes destination using `OD_WHATS_NEW_URL`. Host and review that content under the deployment's own service. Do not fall back to an upstream marketing site when the destination is missing or unavailable.

The existing feed format is retained for compatibility. A feed entry can carry version, title, body, images, and links; consumers must continue validating URLs and respecting dismissal state.

`docs/whats-new.json` is the in-repo document the daemon serves; `pnpm guard` validates it (`scripts/check-whats-new-document.ts`). Current delivery and deployment acceptance are tracked in the [self-hosted refactor](../specs/current/design-loom-selfhost-refactor.md).
