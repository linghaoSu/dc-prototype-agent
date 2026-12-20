ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim
ARG RUNTIME_IMAGE=${NODE_IMAGE}
ARG BUNDLE_SOURCE=source

# Source edits rerun this cheap projection, but COPY hashes only install inputs.
FROM ${NODE_IMAGE} AS manifests
RUN --mount=type=bind,target=/context \
    node /context/deploy/ci/workspace-manifests.ts /context /manifests

FROM ${NODE_IMAGE} AS build-source
ARG NODE_IMAGE
ARG RUNTIME_IMAGE
ARG NEXT_PUBLIC_OPENPENCIL_URL
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV npm_config_registry=${NPM_REGISTRY}

ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG http_proxy
ARG https_proxy
ARG no_proxy
ARG NO_PROXY

ENV HTTP_PROXY=${HTTP_PROXY}
ENV HTTPS_PROXY=${HTTPS_PROXY}
ENV http_proxy=${http_proxy}
ENV https_proxy=${https_proxy}
ENV no_proxy=${no_proxy}
ENV NO_PROXY=${NO_PROXY}
ENV CI=true
# Retain bundled CPU inference binaries while avoiding desktop and CUDA downloads.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip

# Bundled ONNX CPU binaries require glibc. Compile other native modules on
# the same base used at runtime; changing only the runtime breaks their ABI.
COPY deploy/ci/configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked test "$NODE_IMAGE" = "$RUNTIME_IMAGE" && \
    node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=manifests /manifests/ ./
COPY deploy/ci/validate-node-headers.ts /tmp/validate-node-headers.ts
# Dependency lifecycle scripts remain enabled; workspace builds follow source COPY.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked corepack enable && \
    corepack prepare pnpm@10.33.2 --activate && \
    node_headers="$(node /tmp/validate-node-headers.ts)" && \
    npm_config_nodedir="$node_headers" pnpm install --frozen-lockfile
COPY packages ./packages
COPY tools ./tools
COPY apps ./apps
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked node scripts/postinstall.mjs && \
    node_headers="$(node /tmp/validate-node-headers.ts)" && \
    pnpm --filter @open-design/daemon build && \
    NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @open-design/web build && \
    npm_config_nodedir="$node_headers" pnpm --filter @open-design/daemon deploy --legacy --prod /app/deploy/daemon && \
    rm /tmp/validate-node-headers.ts && \
    rm -rf \
      /root/.cache \
      /app/deploy/daemon/node_modules/.cache \
      /app/deploy/daemon/node_modules/@types \
      /app/deploy/daemon/node_modules/.pnpm/@types+* \
      /app/deploy/daemon/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/deps \
      /app/deploy/daemon/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3/src && \
    find /app/deploy/daemon/node_modules -type d \( \
      -name test -o \
      -name tests -o \
      -name "__tests__" -o \
      -name docs -o \
      -name doc -o \
      -name example -o \
      -name examples -o \
      -name ".github" \
    \) -prune -exec rm -rf '{}' + && \
    find /app/deploy/daemon/node_modules -type f \( \
      -name "*.md" -o \
      -name "*.markdown" -o \
      -name "*.d.ts" -o \
      -name "*.d.cts" -o \
      -name "*.d.mts" -o \
      -name "*.map" -o \
      -name "*.tsbuildinfo" -o \
      -name "binding.gyp" \
    \) -delete && \
    rm -rf \
      /app/node_modules \
      /app/apps/*/node_modules \
      /app/packages/*/node_modules \
      /app/tools/*/node_modules \
      /app/apps/web/.next

# Stage-2 assets — copied into the build stage so the runtime stage
# can pull them via --from=build instead of reaching back into the
# build context.  This lets the Dockerfile work when the build context
# differs from the repo root (Railway, CI runners with a subdirectory
# context, etc.).
COPY skills ./skills
COPY design-templates ./design-templates
COPY design-systems ./design-systems
COPY craft ./craft
COPY prompt-templates ./prompt-templates
COPY assets ./assets
# `data/plugin-previews/manifest.json` is committed by the bake pipeline and is
# what `resolvePluginPreviewsDir()` looks for at runtime. Without it in the
# image, `loadManifest()` returns `{}` and every plugin silently falls back to
# the live-iframe preview path — the exact cost the bakes exist to avoid.
COPY data ./data
COPY plugins/_official ./plugins/_official

# CI supplies the same Linux/Node outputs; local builds default to source.
FROM scratch AS build-prebuilt
COPY .ci-bundles/daemon /app/deploy/daemon
COPY .ci-bundles/web /app/apps/web/out
COPY .ci-bundles/resources /app

FROM build-${BUNDLE_SOURCE} AS build
WORKDIR /app

FROM scratch AS runtime-inputs-source
COPY deploy/ci/configure-debian-mirror.ts deploy/native-sqlite-smoke.ts /

FROM scratch AS runtime-inputs-prebuilt
COPY .ci-bundles/runtime-inputs /

FROM runtime-inputs-${BUNDLE_SOURCE} AS runtime-inputs

FROM ${RUNTIME_IMAGE} AS runtime-base

COPY --from=runtime-inputs /configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    apt-get update && \
    apt-get install -y --no-install-recommends tini poppler-utils bash git ca-certificates libstdc++6 libgcc-s1 && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s /usr/bin/tini /sbin/tini && \
    groupadd --system --gid 1001 open-design && \
    useradd --system --uid 1001 --gid open-design --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin open-design

ENV NODE_ENV=production
ENV NODE_OPTIONS=--max-old-space-size=192
ENV OD_BIND_HOST=0.0.0.0
ENV OD_PORT=7456

EXPOSE 7456

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/daemon/dist/cli.js", "--no-open"]

FROM runtime-base AS runtime
WORKDIR /app
COPY --from=build --chown=open-design:open-design /app/deploy/daemon ./apps/daemon
COPY --from=build --chown=open-design:open-design /app/apps/web/out ./apps/web/out
COPY --from=build --chown=open-design:open-design /app/skills ./skills
COPY --from=build --chown=open-design:open-design /app/design-templates ./design-templates
COPY --from=build --chown=open-design:open-design /app/design-systems ./design-systems
COPY --from=build --chown=open-design:open-design /app/craft ./craft
COPY --from=build --chown=open-design:open-design /app/prompt-templates ./prompt-templates
COPY --from=build --chown=open-design:open-design /app/data ./data
COPY --from=build --chown=open-design:open-design /app/assets/frames ./assets/frames
COPY --from=build --chown=open-design:open-design /app/assets/community-pets ./assets/community-pets
# Plan §3.J4 / spec §23.3.5 — bundled atom plugins registered on
# daemon boot. The directory contains `plugins/_official/atoms/<atom>/`
# pairs (SKILL.md + open-design.json); registerBundledPlugins() walks
# it on startup so the container ships with first-party atoms reachable
# via the same registry path third-party plugins use.
COPY --from=build --chown=open-design:open-design /app/plugins/_official ./plugins/_official

COPY --from=runtime-inputs /native-sqlite-smoke.ts /tmp/native-sqlite-smoke.ts
RUN ulimit -c 0 && node --expose-gc /tmp/native-sqlite-smoke.ts /app/apps/daemon 13.0.3 && \
    rm /tmp/native-sqlite-smoke.ts

# COPY already assigns application ownership; avoid duplicating those layers.
RUN mkdir -p /app/.od && \
    chown open-design:open-design /app/.od

USER open-design

# ---------------------------------------------------------------------------
# Multi-user Kubernetes daemon, including exec transport and document capture.
FROM runtime-base AS multi-user-base
ARG KUBECTL_VERSION=v1.37.1
ARG KUBECTL_DOWNLOAD_BASE=https://dl.k8s.io/release
ARG TARGETARCH
USER root
RUN case "$KUBECTL_DOWNLOAD_BASE" in \
        https://dl.k8s.io/release|https://files.example.test/dl.k8s.io/release) ;; \
        *) printf '%s\n' 'unsupported kubectl download source' >&2; exit 64 ;; \
    esac && \
    apt-get update && \
    apt-get install -y --no-install-recommends curl chromium fonts-liberation fonts-noto-cjk && \
    printf 'kubectl-binary source=%s version=%s arch=%s\n' "$KUBECTL_DOWNLOAD_BASE" "$KUBECTL_VERSION" "$TARGETARCH" && \
    timeout 900s curl --fail --location --proto '=https' --proto-redir '=https' --silent --show-error --retry 3 --connect-timeout 15 --max-time 600 --retry-max-time 900 --write-out 'kubectl-binary http=%{http_code} bytes=%{size_download} seconds=%{time_total}\n' --output /usr/local/bin/kubectl "${KUBECTL_DOWNLOAD_BASE}/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" && \
    printf '%s\n' 'kubectl-checksum source=official' && \
    timeout 120s curl --fail --location --proto '=https' --proto-redir '=https' --silent --show-error --retry 3 --connect-timeout 15 --max-time 60 --retry-max-time 120 --write-out 'kubectl-checksum http=%{http_code} bytes=%{size_download} seconds=%{time_total}\n' --output /tmp/kubectl.sha256 "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256" && \
    printf '%s  /usr/local/bin/kubectl\n' "$(cat /tmp/kubectl.sha256)" | sha256sum --check && \
    chmod 0755 /usr/local/bin/kubectl && rm /tmp/kubectl.sha256 && \
    rm -rf /var/lib/apt/lists/* && \
    ln -s /usr/bin/chromium /usr/bin/chromium-browser && \
    printf '%s\n' 'CHROMIUM_FLAGS="$CHROMIUM_FLAGS ${CHROMIUM_USER_FLAGS:-}"' > /etc/chromium.d/design-loom
ENV OD_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser
# Debian's launcher loads its settings directory before consuming these flags.
ENV CHROMIUM_USER_FLAGS="--no-sandbox --disable-gpu --disable-dev-shm-usage"
USER open-design

FROM multi-user-base AS multi-user
ARG RELEASE_APP_VERSION
ENV OD_APP_VERSION=${RELEASE_APP_VERSION}
# Copy the payload only after runtime's SQLite smoke succeeds; OS layers stay cached.
COPY --from=runtime --chown=open-design:open-design /app /app
WORKDIR /app
