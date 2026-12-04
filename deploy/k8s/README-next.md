# Kubernetes deployment templates

`base/` defines the daemon, Native Hub, egress gateways, namespace-scoped
agent execution permissions, and workload probes. `overlays/next/` shows a
separate environment with its own public endpoints, NodePorts, persistent
storage and cookie suffix.

Create a site overlay with the namespace, public origins, GitLab server and
OAuth redirect for your installation. Provide the namespace's Secrets and
PersistentVolumes separately. The cluster's workload configuration governs
network access and storage. See the [operator guide](../../docs/deployment/multi-user.md)
and the [daemon data directory contract](../../AGENTS.md).

The deployment pipeline applies the three image digests from one
[GitHub Release](../ci/README.md). The daemon image is also used by both egress
gateways, and the agent image goes in `OD_AGENT_IMAGE`. Apply the daemon
configuration before restarting the daemon. Verify the Hub, daemon and both
egress gateway rollouts in the selected namespace.
