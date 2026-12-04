# Design Loom deployment

Design Loom runs on Kubernetes with one web-serving daemon, a Native Hub and
isolated agent pods. Use the [Kubernetes templates](k8s/README-next.md) and the
[operator guide](../docs/deployment/multi-user.md).

GitHub Actions builds the daemon, Hub and agent images. A GitHub Release
provides all three digest references through `deployment-manifest.json`. The
deployment pipeline reads that asset and applies it to an existing environment.
Site credentials and storage are configured in the deployment environment.

See the [release workflow](ci/README.md) for how to validate, publish and consume
a release. The [daemon data directory contract](../AGENTS.md) governs storage.
