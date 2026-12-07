# Design Loom

<p align="center"><b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a></p>

<img src="apps/web/public/design-loom.svg" alt="Design Loom" width="88" />

A self-hosted design workspace for HTML prototypes, editable project files, documents, and GitLab-backed collaboration.

[简体中文](docs/i18n/README.zh-CN.md) · [Quickstart](QUICKSTART.md) · [Workbench guide](https://linghaosu.github.io/dc-prototype-agent/) · [Delivery status](specs/current/design-loom-selfhost-refactor.md)

## Current capabilities

- Preview HTML/CSS/JavaScript prototypes and edit their source files.
- Create and revise documents through the project workflow.
- Use configured local agent CLIs or your own model credentials.
- Keep GitLab identity, group membership, repository visibility, branches, reviews, and version history as the collaboration authority.
- Preserve immutable design-system packages, source evidence, assets, and existing project snapshots.

JSX/TSX component execution, React component previews, and GenUI generation are retired product capabilities. React remains the application's implementation framework. Historical source and snapshots remain readable as data; they do not regain execution privileges. The structured design runtime UI, CLI, HTTP routes, and automatic certification/repair have also been removed. Design-system catalogue content and GitLab-backed version publishing and upgrades remain available; see the [retained design-system boundary](docs/structured-design-runtime.md).

Direct element editing, prototype state graphs, and permission-aware share navigation are delivered in individually verifiable slices. The [current plan](specs/current/design-loom-selfhost-refactor.md) distinguishes existing behavior, work awaiting acceptance, and work still to implement.

## Run from this checkout

Use Node 24 and Corepack with the pinned pnpm 10.33.2. Configure `OD_DATA_DIR` according to the [daemon data directory contract](AGENTS.md#daemon-data-directory-contract).

```sh
corepack pnpm install --frozen-lockfile
: "${OD_DATA_DIR:?Configure an isolated daemon data root}"
corepack pnpm tools-dev start web --namespace design-loom-dev
```

Use the same namespace with `tools-dev status`, `logs`, `stop`, and `restart`. For a browser-only foreground session, use `corepack pnpm tools-dev run web`. Design Loom ships only as a web + daemon + hub server deployment on Kubernetes ([manifests](deploy/k8s), [multi-user guide](docs/deployment/multi-user.md), [Hub guide](docs/deployment/self-hosted-hub.md)). GitLab and Native Hub provide its identity and collaboration boundaries.

## Development

```sh
corepack pnpm guard
corepack pnpm typecheck
```

Builds and tests stay package-scoped and run in GitHub Actions. Follow [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md). The public CLI keeps `od` compatibility and the `designloom` alias; target a running daemon explicitly with `--daemon-url` when several are running.

## Attribution and license

Design Loom is independently maintained in [this repository](https://github.com/linghaoSu/dc-prototype-agent). It derives from OpenDesign by Nexu Labs and its contributors. Existing copyright, license notices, and third-party attribution remain intact. The repository is licensed under [Apache 2.0](LICENSE).
