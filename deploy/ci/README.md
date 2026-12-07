# GitHub Actions and release delivery

[CI](../../.github/workflows/ci.yml) validates pull requests and pushes to
`main` on GitHub-hosted runners. The four lanes in
[`validate.sh`](../../.github/scripts/validate.sh) cover repository guards,
type checking, the contracts suite, daemon and browser integration tests,
Native Hub tests, and the web tests and static build.

Dispatch [Release](../../.github/workflows/release.yml) from `main`. Leave the
version blank for a hosted image build and smoke test. Enter a new
`vMAJOR.MINOR.PATCH` tag to publish. The workflow runs validation, including the
Workbench integration and browser suites, before building and smoke-testing
the three Linux AMD64 images and pushing them to GHCR. The published tag and
the manifest commit identify the same source. The deployed daemon reports the
release version in `/api/health`.

The `deployment-manifest.json` asset has schema version 1, repository, tag,
source commit, platform, and digest references for `daemon`, `hub` and `agent`.
The workflow verifies that all three digest references are publicly readable
before publishing the Release. New GHCR packages start private. The package
owner sets visibility once for each role and reruns publication if the
first run stops at that check.

The release also carries an OCI archive for each digest. Archives over 512 MiB
include 32 MiB parts so site runners can transfer them in parallel. The receiver
checks each part, the assembled archive checksum, and the image manifest digest
before importing the image into a site registry.

GitLab's deployment pipeline reads the published asset and applies its digests
to the configured Kubernetes namespace. Its deployment configuration owns
cluster access, rollout verification and the selected environment. The source
repository and GitHub Actions require no cluster credentials.
