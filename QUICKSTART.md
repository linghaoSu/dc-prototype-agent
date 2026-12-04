# Design Loom quickstart

Use this checkout and your own configured services. The web app and the `od` CLI share the daemon HTTP API; GitLab remains the authority for multi-user collaboration.

## Prerequisites

- Node `~24` and the Corepack-pinned `pnpm@10.33.2`.
- A configured local agent CLI or supported model provider credentials.
- For multi-user deployments, an operator-managed Hub and GitLab instance.

Use the [daemon data directory contract](AGENTS.md#daemon-data-directory-contract) when configuring `OD_DATA_DIR`. A tools-dev namespace alone does not isolate daemon data. Do not point development at a deployment's data.

## Install and start

```sh
corepack pnpm install --frozen-lockfile
: "${OD_DATA_DIR:?Configure an isolated daemon data root}"
corepack pnpm tools-dev run web
```

Use the URL reported by tools-dev. To start daemon and web in the background:

```sh
corepack pnpm tools-dev start web --namespace design-loom-dev
corepack pnpm tools-dev status --namespace design-loom-dev --json
corepack pnpm tools-dev logs --namespace design-loom-dev --json
corepack pnpm tools-dev stop --namespace design-loom-dev --json
```

`tools-dev` owns local lifecycle and port selection. Use `--daemon-port` and `--web-port` when needed; removed root lifecycle aliases are not supported.

## First project

Choose a detected local agent or configure your provider. If a CLI is missing, ensure its executable is on the daemon's `PATH`, then rescan in **Models & providers → Local CLI**. Installing or authenticating an agent happens in that agent's own environment.

Open a project to browse its file tree, preview an HTML prototype, or continue document work. The application no longer compiles or executes JSX/TSX prototypes and does not generate GenUI surfaces. Existing historical files remain available for inspection. Vue is a separate supported source boundary; see the [runtime guide](docs/structured-design-runtime.md).

UI and `od` commands use the same daemon APIs. Use `--json` for automation and `--prompt-file <path|->` for long requests. Pass `--daemon-url` when several daemons are running.

## Self-hosted multi-user deployment

Follow [the Hub deployment guide](docs/deployment/self-hosted-hub.md), [multi-user boundaries](docs/deployment/multi-user.md), and [the deployment control plane](deploy/README.md). Build the intended checkout rather than pulling a provider's official application image. Keep OAuth settings, encryption keys, and credentials in deployment configuration, outside Git.

GitLab user identity, group membership, and repository visibility determine access. Sharing never grants anonymous access to a user's live clone; public content must use the authorized published bundle. Current deployment witnesses and remaining acceptance work are tracked in [the delivery document](specs/current/design-loom-selfhost-refactor.md).

## Checks and troubleshooting

```sh
corepack pnpm guard
corepack pnpm typecheck
```

Package tests and builds run in the GitLab pipeline (`.gitlab-ci.yml`); locally, run only the package-scoped command you need (`pnpm --filter <package> ...`). If native SQLite bindings fail after changing Node versions, reinstall with the pinned runtime. If an agent cannot launch, inspect tools-dev logs and verify its executable and authentication in the daemon environment.

The [current delivery plan](specs/current/design-loom-selfhost-refactor.md) is the product status source.
