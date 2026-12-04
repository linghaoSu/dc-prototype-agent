# Design Loom Hub image

The Native Hub is packaged by this directory's `Dockerfile` and built only by
the [GitLab image pipeline](../ci/README.md). It is deployed with the daemon to
Kubernetes. Service runtime installation uses the [deployment guide](../README.md).

The image runs as UID/GID `1001`, serves port `18790`, and exposes `/healthz`.
It ships the frozen-lockfile production dependencies with the Hub's built
`dist`, SQLite `migrations` and console `templates`. OAuth configuration and
encryption keys are supplied through Kubernetes Secrets rather than baked into
the image. The OAuth redirect URI must use the externally reachable Hub origin;
see the [Hub configuration reference](../../tools/od-hub/README.md).

The pre-launch v2 deployment starts on the empty `hub-data-v2` claim. The Hub
records schema epoch 2 on first open and refuses any unmarked or different-epoch
database before migrations run. Do not copy the retired Hub database, blobs or
keyring into this volume. Keep the retired image, volume and keyring paired
offline only for rollback. For later epoch-2 backups, capture SQLite and blobs
together while writes are stopped or through a consistent SQLite backup, and
preserve that epoch's `TOKEN_ENC_KEY` outside the repository. Set
`HUB_REQUIRE_TOKEN_ENC_KEY=1` for the deployment; a missing key must fail startup.
For a later rotation within epoch 2, inspect with `admin rewrap --dry-run --json`
and retain previous epoch-2 keys until the actual rewrap reports no remaining envelopes.

Reverse proxies must preserve SSE responses without buffering and permit the
Hub's authorization headers. Verify `/healthz`, a real OAuth return, directory
membership and daemon token exchange before activating a replacement. Follow
the [root data-directory contract](../../AGENTS.md#daemon-data-directory-contract)
for daemon-managed data.
