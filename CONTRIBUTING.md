# Contributing to Design Loom

Changes target this independent fork and its self-hosted users. Use a small, reviewable slice with a concrete problem, behavior, and validation. No upstream issue or pull request is required by this fork's delivery workflow.

## Local setup

Follow [QUICKSTART.md](QUICKSTART.md), [AGENTS.md](AGENTS.md), and the guidance for each directory you change. Node `~24` and Corepack-pinned `pnpm@10.33.2` are required. Configure daemon storage using the [data directory contract](AGENTS.md#daemon-data-directory-contract).

```sh
corepack pnpm install --frozen-lockfile
: "${OD_DATA_DIR:?Configure an isolated daemon data root}"
corepack pnpm tools-dev run web
corepack pnpm guard
corepack pnpm typecheck
```

## Where changes belong

| Capability | Owner |
| --- | --- |
| Browser UI | `apps/web` |
| HTTP APIs, execution, CLI | `apps/daemon` |
| Shared pure DTOs | `packages/contracts` |
| Self-hosted control plane | `tools/od-hub` |
| Agent utilities and templates | `skills/`, `design-templates/` |
| Design systems and craft | `design-systems/`, `craft/` |
| Cross-app and browser acceptance | `e2e` |

Read [skills contribution guidance](docs/skills-contributing.md) before adding skills or templates. Existing third-party packages retain their authorship and license files.

## Product boundaries

- New user capabilities close UI, HTTP, and `od` CLI surfaces together. Share DTOs in contracts; support `--json` and `--prompt-file <path|->`.
- GitLab identity, membership, repository visibility, and review objects remain authoritative. Do not invent parallel access tables or bypass actor checks.
- Preserve document snapshots, immutable version packages, source metadata, and assets when changing execution paths.
- JSX/TSX product execution, React component preview, and GenUI generation are retired. Application React source and historical data remain. Vue is an independent path, not a reason to restore retired React execution.
- Use Design Loom public identity and the existing authored icons. Unconfigured telemetry destinations must stay disabled.
- Preserve compatibility package names, protocol keys, and persisted paths unless an explicit migration is part of the slice. Avoid unrelated framework rewrites.

## Validation and review

Run the checks in GitHub Actions. Add a gating test to the matching lane in `.github/scripts/validate.sh`. Summarize the change and its verification in the pull request template.

Follow [the review guide](docs/code-review-guidelines.md). Use [.github/pull_request_template.md](.github/pull_request_template.md) if a review request is created. Describe the user-visible entry point, tests, and remaining limits; attach UI screenshots for visible changes. Git commits must not include co-author metadata. Do not publish, merge, or send external messages as part of a local slice unless requested.

For bug reports, include the affected version, reproduction steps, relevant command and sanitized logs, and an entry-point screenshot when useful. Feedback targets [this fork](https://github.com/linghaoSu/dc-prototype-agent/issues), never an automatically selected upstream repository.

## License

By contributing, you agree your contribution is licensed under the [Apache-2.0 License](LICENSE) of this repository, except where a bundled skill or template carries its own `LICENSE` file. Known MIT-licensed exceptions include [`design-templates/guizang-ppt/`](design-templates/guizang-ppt/), which retains authorship attribution to [op7418](https://github.com/op7418), [`design-templates/html-ppt/`](design-templates/html-ppt/), which retains authorship attribution to [lewislulu](https://github.com/lewislulu), and [`skills/web-clone/`](skills/web-clone/), which retains authorship attribution to [Jane Xiaoer](https://github.com/Jane-xiaoer). Existing copyright and third-party credits are retained.
