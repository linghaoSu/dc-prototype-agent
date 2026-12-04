# tools/AGENTS.md

Follow the root `AGENTS.md` first. This file only records module-level boundaries for `tools/`.

## Active tools

- `tools/dev` provides `@open-design/tools-dev` and the `tools-dev` bin. It is the only currently active local development lifecycle control plane.
- `pnpm tools-dev` manages daemon -> web.
- `pnpm tools-dev run web` runs foreground daemon + web for the Playwright webServer flow.
- `pnpm tools-dev inspect daemon|web` reads runtime status through sidecar IPC.
- `tools/od-hub` provides `@open-design/tools-od-hub` with the `od-hub` Design Loom native self-host control plane; see `tools/od-hub/README.md`. Native consumers use HTTP capability discovery and actor-scoped authorization; GitLab remains the identity, Group-membership, and repository authority, and settings/resources reuse the existing CAS stores. Do not add a second IAM/settings model, legacy collaboration fallback, or an official endpoint fallback. Kubernetes deployment lives in `deploy/k8s/` (on `next`: base + `overlays/next`; the legacy environment deploys only from a `main` checkout); the Hub image recipe lives in `deploy/od-hub/` and is pinned by `deploy/tests/od-hub-deploy.test.ts`. Only the GitLab `main` (legacy) and `next` pipelines build/publish the three deployment images, each line into its own repositories, to `registry.example.test/ci`.

## Retired tools

- `tools/pr` (`pnpm tools-pr`, upstream maintainer PR-duty automation) has been removed; do not restore it.
- `tools/pack`, `tools/release`, and `tools/serve` (packaged desktop build, release metadata/catalogue publishing, updater fixtures) were removed with the Electron distribution. Deployment images are built only by GitHub Actions from `deploy/`.

## Build scope

- Namespace controls tools-dev data/log/runtime/cache paths. Ports are transient transport details and must not participate in path decisions.
- There is no root `pnpm build` aggregate. Use package-scoped builds for source packages.

## Orchestration boundary

- Tool tests live in each tool's `tests/` directory, sibling to `src/`; keep `src/` source-only and do not add new `*.test.ts` or `*.test.tsx` files under `src/`.
- Orchestration layers must consume primitives from `@open-design/sidecar-proto`, `@open-design/sidecar`, and `@open-design/platform`.
- Do not hand-build `--od-stamp-*` args, process-scan regexes, runtime tokens, process roles, or duplicate namespace/source args in `tools/dev`.
- Port flags are authoritative inputs: `--daemon-port` and `--web-port`. Internal env vars are `OD_PORT` and `OD_WEB_PORT`; do not introduce `NEXT_PORT`.

## Common tools commands

Tool tests and type checking run in GitHub Actions. See root AGENTS.md.

```bash
pnpm --filter @open-design/tools-dev typecheck
pnpm --filter @open-design/tools-dev build
pnpm --filter @open-design/tools-od-hub typecheck
pnpm --filter @open-design/tools-od-hub build
pnpm --filter @open-design/tools-od-hub test
pnpm tools-dev status --json
pnpm tools-dev logs --json
pnpm tools-dev check
```
