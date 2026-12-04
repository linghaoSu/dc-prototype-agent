# Design Loom privacy and data handling

Design Loom can run on one machine or on an operator-managed server. In a shared deployment, project files, credentials, logs, and account settings live with that operator. Local storage does not mean the browser user owns or controls the server. Configure storage according to the [daemon data directory contract](AGENTS.md#daemon-data-directory-contract).

## Network destinations

Design Loom ships without an updater and without a telemetry destination. It does not select an official hosted account, model service, landing page, or telemetry endpoint for the user.

Deployments can explicitly configure model providers, agent integrations, connectors, analytics, and release services. Those requests go to the destinations selected by the deployment operator or user. Model-backed work still needs the selected provider; disabling analytics does not make generation offline. External agents can also have their own data handling policies.

Review operator configuration and actual outgoing requests before making a privacy promise for a deployment. This document does not claim that every third-party agent, provider, or connector keeps data on the same host.

## Optional analytics and safety diagnostics

When a deployment configures telemetry, **Settings → Privacy** controls the optional metrics and conversation/tool-content categories. A local preference alone does not create a telemetry destination.

- Metrics can include run counts, token usage, errors, duration, interaction events, performance, and privacy-masked replay.
- Conversation/tool-content traces can include prompts, responses, tool inputs and outputs, prompt context, and attachment/artifact metadata. They require both metrics and content sharing to be enabled. Existing truncation and redaction rules still apply.
- Configured safety/reliability reporting is separate from the optional analytics controls. It can send bounded diagnostics about crashes, startup, streams, and stuck runs even when optional analytics is off. With no configured destination, nothing is sent.

Configured transports may use PostHog, Langfuse, or an operator-managed relay. Receivers can observe the request's network address even when an event uses an anonymous installation ID. Redaction reduces exposure; it does not make an arbitrary payload or transport anonymous by itself.

## Credentials and project authority

Provider credentials are operational inputs, not analytics fields. They are held by the configured daemon, self-hosted control plane, or external agent as appropriate and used for the selected provider. In shared deployments, administrators must protect those stores and restrict access; browser users must not assume keys are stored only on their own computer.

GitLab identity, membership, repository visibility, and review authority govern project access. Published sharing serves authorized snapshot bundles. An anonymous share must not read another user's live clone. See the [self-hosted guide](docs/design-loom.md) and [current delivery plan](specs/current/design-loom-selfhost-refactor.md).

## Local privacy reset and retention

**Settings → Privacy → Delete my data** rotates the local analytics identifier and disables optional metrics/content sharing. It does not delete project files, GitLab history, provider records, or telemetry already received by a server. It does not override configured safety reporting. Server-side deletion and retention belong to the deployment operator and the receiving service.

Update this page alongside changes to destinations, payloads, or retention. Deployment questions and deletion requests should go to the operator of the service you use. Repository feedback belongs to [this fork](https://github.com/linghaoSu/dc-prototype-agent/issues).
