ARG VALIDATE_IMAGE=registry.example.test/ci/design-loom-ci-node-validate@sha256:acf4d815c78bfd0dfb6657fd6e4904a747a63849330ac4c61606bdf262a022b8
ARG DEPS_IMAGE=${VALIDATE_IMAGE}

FROM ${VALIDATE_IMAGE} AS manifests
ARG VALIDATE_IMAGE
ARG NPM_REGISTRY
RUN --mount=type=bind,target=/context \
    node /context/deploy/ci/workspace-manifests.ts /context /manifests && \
    node /context/deploy/ci/workspace-image-key.ts /context /deps-hash "$VALIDATE_IMAGE" "$NPM_REGISTRY"

FROM scratch AS identity
COPY --from=manifests /deps-hash /deps-hash

FROM ${VALIDATE_IMAGE} AS base
ARG NPM_REGISTRY
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV npm_config_registry=${NPM_REGISTRY}
ENV CI=true
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
ENV NODE_OPTIONS=--no-experimental-webstorage
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

FROM base AS install
COPY --from=manifests /manifests /manifests
COPY deploy/ci/validate-node-headers.ts /tmp/validate-node-headers.ts
# Store and installation share ONE mount; /app also keeps pnpm's absolute launchers valid.
RUN --mount=type=cache,id=design-loom-ci-deps,target=/app,sharing=locked \
    find /app -mindepth 1 -maxdepth 1 ! -name .pnpm-store -exec rm -rf {} + && \
    cp -a /manifests/. /app/ && \
    node_headers="$(node /tmp/validate-node-headers.ts)" && \
    OPEN_DESIGN_POSTINSTALL_PHASE=dependencies npm_config_nodedir="$node_headers" \
      pnpm install --frozen-lockfile --store-dir /app/.pnpm-store --package-import-method hardlink && \
    mkdir /snapshot && \
    find /app -mindepth 1 -maxdepth 1 ! -name .pnpm-store -exec cp -a -t /snapshot/ {} +

FROM base AS deps
COPY --from=install /snapshot/ /app/

FROM ${DEPS_IMAGE} AS workspace
WORKDIR /app
COPY . .
ARG OPEN_DESIGN_POSTINSTALL_CONCURRENCY=6
RUN OPEN_DESIGN_POSTINSTALL_PHASE=build node scripts/postinstall.mjs && \
    pnpm --filter @open-design/tools-od-hub build && \
    node deploy/ci/workspace-bins.ts
# Production packaging is also prepared here, never by a consumer job.
RUN --mount=type=cache,id=design-loom-ci-deps,target=/pnpm-cache,sharing=locked \
    PNPM_STORE_DIR=/pnpm-cache/.pnpm-store node deploy/ci/build-bundles.ts dependencies
RUN ulimit -c 0 && \
    node --expose-gc deploy/native-sqlite-smoke.ts /app/apps/daemon 13.0.3 && \
    node --expose-gc deploy/native-sqlite-smoke.ts /app/tools/od-hub 13.0.3 && \
    node --expose-gc deploy/native-sqlite-smoke.ts /app/.tmp/ci-deps/agent-daemon 13.0.3 && \
    node --expose-gc deploy/native-sqlite-smoke.ts /app/.tmp/ci-deps/hub/tools/od-hub 13.0.3
