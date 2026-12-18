# Design Loom — the agent image every multi-user run executes inside.
#
# The daemon creates a scoped Kubernetes pod from this image; each run uses
# kubectl exec through /od/bin/od-exec-shim. The
# image carries: the latest Codex and Claude CLIs (versions.env), the pinned
# Cursor CLI (CURSOR_CLI_VERSION), the `od` CLI so child-
# side `od …` subcommands reach the daemon over OD_DAEMON_URL + OD_TOOL_TOKEN,
# hyperframes, the bundled skills / design-systems / craft / design-templates
# (consumed when OD_AGENT_IMAGE_PROVIDES_RESOURCES=1), and the manifest the
# daemon reads for exact installed agent versions. Hyperframes stays pinned.
#
#   docker build -f deploy/agent-image/Dockerfile \
#     --build-arg AGENT_CLI_REFRESH=$(date +%s) \
#     --build-arg GIT_SHA=$(git rev-parse HEAD) -t od-agent:local .
#
# Invariants the daemon preflight checks against this image:
#   * label org.opendesign.agent-uid == the daemon's OD_AGENT_UID (default:
#     the daemon's own uid, 1001 in deploy/Dockerfile) — the per-user homes
#     are created 0700 by the daemon, so the subject must run as the same uid.
#   * /od/image-manifest.json exists (schema 1).
#   * pods have a read-only root, no capabilities or service-account token,
#     and only the requester's scoped volume mounts.
ARG NODE_IMAGE=docker.io/library/node:24-trixie-slim
ARG BUNDLE_SOURCE=source
ARG OD_AGENT_UID=1001
ARG OD_AGENT_GID=1001
ARG GIT_SHA=unknown
# 1 = overlay mocks/bin over the agent CLIs for isolated test pods.
ARG OD_AGENT_IMAGE_MOCKS=0

# Source edits rerun this cheap projection, but COPY hashes only install inputs.
FROM ${NODE_IMAGE} AS manifests
RUN --mount=type=bind,target=/context \
    node /context/deploy/ci/workspace-manifests.ts /context /manifests

# ---------------------------------------------------------------------------
# daemon-build: the `od` CLI (apps/daemon dist) the subject calls. Same pnpm
# deploy shape as deploy/Dockerfile so the two images ship the same daemon code.
FROM ${NODE_IMAGE} AS daemon-source
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
ENV npm_config_registry=${NPM_REGISTRY}
ENV CI=true
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY deploy/ci/configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=manifests /manifests/ ./
COPY deploy/ci/validate-node-headers.ts /tmp/validate-node-headers.ts
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked corepack enable && corepack prepare pnpm@10.33.2 --activate \
  && node_headers="$(node /tmp/validate-node-headers.ts)" \
  && npm_config_nodedir="$node_headers" pnpm install --frozen-lockfile
COPY packages ./packages
COPY tools ./tools
RUN node scripts/postinstall.mjs build
COPY apps/daemon ./apps/daemon
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked pnpm --filter @open-design/daemon build \
  && node_headers="$(node /tmp/validate-node-headers.ts)" \
  && npm_config_nodedir="$node_headers" pnpm --filter @open-design/daemon deploy --legacy --prod /opt/od/daemon \
  && rm /tmp/validate-node-headers.ts \
  && rm -rf /opt/od/daemon/node_modules/.cache \
  && chmod -R a+rX /opt/od/daemon
COPY skills /app/skills
COPY design-systems /app/design-systems
COPY craft /app/craft
COPY design-templates /app/design-templates

FROM scratch AS daemon-prebuilt
COPY .ci-bundles/agent-daemon /opt/od/daemon
COPY .ci-bundles/resources /app

FROM daemon-${BUNDLE_SOURCE} AS daemon-build

# ---------------------------------------------------------------------------
# agents: the latest CLIs under /od/agents (npm --prefix), plus hyperframes.
FROM ${NODE_IMAGE} AS agents
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=${NPM_REGISTRY}
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY deploy/ci/configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*
COPY deploy/agent-image/versions.env deploy/agent-image/check-versions.mjs deploy/agent-image/write-manifest.mjs /od/build/
# Change on every build to refresh npm tags without reusing this layer.
ARG AGENT_CLI_REFRESH
RUN set -eu; : "${AGENT_CLI_REFRESH:-}"; \
     node /od/build/check-versions.mjs /od/build/versions.env; \
     mkdir -p /od/agents; \
     specs=""; while IFS='=' read -r key spec; do \
       case "$key" in ''|\#*) continue;; esac; specs="$specs $spec"; \
     done < /od/build/versions.env; \
     # CLIs that ship their binary as a per-platform optional dependency
     # (codex, claude) install "successfully" without it when the mirror has
     # not synced that platform package yet, and then cannot start. npm itself
     # retries each fetch (ECONNRESET from the mirror, job 2929554); a failed
     # install or a dead CLI reinstalls up to three more times, then fails the
     # build instead of shipping a broken image.
     attempt=1; while :; do \
       broken=""; \
       if npm install -g --prefix /od/agents --no-audit --no-fund --loglevel=error \
            --fetch-retries=5 --fetch-retry-maxtimeout=60000 $specs; then \
         for bin in claude codex; do \
           /od/agents/bin/$bin --version >/dev/null 2>&1 || broken="$broken $bin"; \
         done; \
       else broken=" (npm install failed)"; fi; \
       [ -z "$broken" ] && break; \
       if [ "$attempt" -ge 4 ]; then echo "agent CLI install failed:$broken" >&2; for bin in claude codex; do /od/agents/bin/$bin --version || true; done; exit 1; fi; \
       echo "agent CLI install failed:$broken; retrying install ($attempt)" >&2; attempt=$((attempt + 1)); npm cache clean --force; sleep 60; \
     done; \
     npm cache clean --force

# Cursor CLI: no npm package, so the pinned release tarball (verified layout:
# top-level dist-package/, entry dist-package/cursor-agent). The archive must
# match the sha256 pinned per architecture for CURSOR_CLI_VERSION — also when
# CURSOR_DOWNLOAD_BASE points at a mirror of downloads.cursor.com/lab — and
# its paths are checked before extraction. Bumping the version means bumping
# both hashes (deploy/tests/agent-image.test.ts checks they are set).
ARG TARGETARCH
ARG CURSOR_CLI_VERSION=2026.11.17-f532c45
ARG CURSOR_CLI_SHA256_X64=189ed41d8963cd22dcdafbbd62f072cc55ac08374c922dbd04aee525f4018ab6
ARG CURSOR_CLI_SHA256_ARM64=dff929e5e5ace2ced880290095df5938545267d73fd1d84be669be75dbdc1558
ARG CURSOR_DOWNLOAD_BASE=https://downloads.cursor.com/lab
RUN set -eu; \
     case "${TARGETARCH:-amd64}" in amd64) arch=x64; sha="$CURSOR_CLI_SHA256_X64";; arm64) arch=arm64; sha="$CURSOR_CLI_SHA256_ARM64";; *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1;; esac; \
     url="${CURSOR_DOWNLOAD_BASE}/${CURSOR_CLI_VERSION}/linux/${arch}/agent-cli-package.tar.gz"; \
     node -e 'const [u, o] = process.argv.slice(1); const fs = require("fs"); (async () => { for (let a = 1; a <= 4; a++) { try { const r = await fetch(u, { signal: AbortSignal.timeout(240000) }); if (!r.ok) throw new Error(u + " -> " + r.status); fs.writeFileSync(o, Buffer.from(await r.arrayBuffer())); return; } catch (e) { console.error("cursor fetch attempt " + a + " failed: " + String(e)); if (a === 4) process.exit(1); await new Promise((res) => setTimeout(res, 1000 * a)); } } })();' "$url" /tmp/cursor-cli.tgz; \
     echo "${sha}  /tmp/cursor-cli.tgz" | sha256sum -c -; \
     if tar -tzf /tmp/cursor-cli.tgz | grep -Eq '^/|(^|/)\.\.(/|$)'; then echo "cursor CLI archive has unsafe paths" >&2; exit 1; fi; \
     mkdir -p /od/agents/opt/cursor-agent /od/agents/bin; \
     tar -xzf /tmp/cursor-cli.tgz -C /od/agents/opt/cursor-agent --strip-components=1 --no-same-owner; \
     rm /tmp/cursor-cli.tgz; \
     test -x /od/agents/opt/cursor-agent/cursor-agent; \
     printf '%s\n' "$CURSOR_CLI_VERSION" > /od/agents/opt/cursor-agent/VERSION; \
     ln -sf ../opt/cursor-agent/cursor-agent /od/agents/bin/cursor-agent; \
     ln -sf ../opt/cursor-agent/cursor-agent /od/agents/bin/agent; \
     /od/agents/bin/cursor-agent --version

# Antigravity CLI (`agy`): no npm package, so the pinned release tarball
# (verified via antigravity.google/cli/install.sh: top-level `antigravity`
# binary). Verified against the sha512 pinned per architecture for
# AGY_CLI_VERSION before listing or extraction.
ARG AGY_CLI_VERSION=1.6.0-6289397793030144
ARG AGY_CLI_SHA512_X64=213ec4765c6d34a570a65755ab67ffb3f64888be7481e2359873aaaa828a99bda23e8b982375a560d05026b52fa12a4750e791b129b78659a35a4fc0669ca843
ARG AGY_CLI_SHA512_ARM64=ca6f71b519e4d00c010dc15895c49eddf51cd7701cd2a8c2629b2fa29d5e5f383600988d18f240531cf4318561315e2f133e51cb92d6e7b28043a152de8a4564
ARG AGY_DOWNLOAD_BASE=https://storage.googleapis.com/antigravity-public/antigravity-cli
RUN set -eu; \
     case "${TARGETARCH:-amd64}" in amd64) dir=linux-x64; file=cli_linux_x64.tar.gz; sha="$AGY_CLI_SHA512_X64";; arm64) dir=linux-arm; file=cli_linux_arm64.tar.gz; sha="$AGY_CLI_SHA512_ARM64";; *) echo "unsupported arch ${TARGETARCH}" >&2; exit 1;; esac; \
     url="${AGY_DOWNLOAD_BASE}/${AGY_CLI_VERSION}/${dir}/${file}"; \
     node -e 'const [u, o] = process.argv.slice(1); const fs = require("fs"); (async () => { for (let a = 1; a <= 4; a++) { try { const r = await fetch(u, { signal: AbortSignal.timeout(240000) }); if (!r.ok) throw new Error(u + " -> " + r.status); fs.writeFileSync(o, Buffer.from(await r.arrayBuffer())); return; } catch (e) { console.error("agy fetch attempt " + a + " failed: " + String(e)); if (a === 4) process.exit(1); await new Promise((res) => setTimeout(res, 1000 * a)); } } })();' "$url" /tmp/agy-cli.tgz; \
     echo "${sha}  /tmp/agy-cli.tgz" | sha512sum -c -; \
     if tar -tzf /tmp/agy-cli.tgz | grep -Eq '^/|(^|/)\.\.(/|$)'; then echo "agy CLI archive has unsafe paths" >&2; exit 1; fi; \
     mkdir -p /od/agents/opt/antigravity /od/agents/bin; \
     tar -xzf /tmp/agy-cli.tgz -C /od/agents/opt/antigravity --no-same-owner antigravity; \
     rm /tmp/agy-cli.tgz; \
     mv /od/agents/opt/antigravity/antigravity /od/agents/opt/antigravity/agy; \
     chmod 0755 /od/agents/opt/antigravity/agy; \
     test -x /od/agents/opt/antigravity/agy; \
     printf '%s\n' "$AGY_CLI_VERSION" > /od/agents/opt/antigravity/VERSION; \
     ln -sf ../opt/antigravity/agy /od/agents/bin/agy; \
     /od/agents/bin/agy --version

# Both CI and local builds record the versions actually installed in this image.
ARG OD_AGENT_IMAGE_MOCKS
COPY --from=daemon-build /opt/od/daemon/package.json /opt/od/daemon/package.json
RUN --mount=type=bind,target=/context \
    node /context/deploy/ci/stage-agent-runtime.ts /context /opt/od/daemon /od/agents /od "${OD_AGENT_IMAGE_MOCKS}"

# ---------------------------------------------------------------------------
# runtime
FROM scratch AS runtime-inputs-source
COPY deploy/ci/configure-debian-mirror.ts deploy/native-sqlite-smoke.ts /

FROM scratch AS runtime-inputs-prebuilt
COPY .ci-bundles/runtime-inputs /

FROM runtime-inputs-${BUNDLE_SOURCE} AS runtime-inputs

FROM ${NODE_IMAGE}
ARG OD_AGENT_UID
ARG OD_AGENT_GID

COPY --from=runtime-inputs /configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git curl ripgrep procps util-linux python3 python-is-python3 poppler-utils tini \
    && rm -rf /var/lib/apt/lists/* \
    # Agents reach for `python` first; the system prompt names both and their version.
    && python --version 2>&1 | grep -E '^Python 3\.' && python3 --version 2>&1 | grep -E '^Python 3\.' \
    # The uid/gid must EQUAL the daemon's (per-user homes are 0700). Debian
    # may already own the number (e.g. a bare-host macOS developer gid 20 is
    # `dialout`), so reuse an existing group/user with that id instead of
    # failing; only the numeric identity matters to the bind mounts.
    && (getent group "${OD_AGENT_GID}" >/dev/null || groupadd -g "${OD_AGENT_GID}" od) \
    && if getent passwd "${OD_AGENT_UID}" >/dev/null; then \
         usermod -l od -d /home/od -m -s /bin/sh -g "${OD_AGENT_GID}" "$(getent passwd "${OD_AGENT_UID}" | cut -d: -f1)"; \
       else \
         useradd -u "${OD_AGENT_UID}" -g "${OD_AGENT_GID}" -m -d /home/od -s /bin/sh od; \
       fi \
    && test "$(id -u od)" = "${OD_AGENT_UID}" && test "$(id -g od)" = "${OD_AGENT_GID}"

COPY --from=daemon-build /opt/od/daemon /opt/od/daemon
COPY --from=daemon-build /app/skills /od/skills
COPY --from=daemon-build /app/design-systems /od/design-systems
COPY --from=daemon-build /app/craft /od/craft
COPY --from=daemon-build /app/design-templates /od/design-templates
# Includes /od/image-manifest.json, launchers and optional local mock overlay.
COPY --from=agents /od /od

COPY --from=runtime-inputs /native-sqlite-smoke.ts /tmp/native-sqlite-smoke.ts
RUN ulimit -c 0 && node --expose-gc /tmp/native-sqlite-smoke.ts /opt/od/daemon 13.0.3 && \
    rm /tmp/native-sqlite-smoke.ts

ARG GIT_SHA
LABEL org.opendesign.agent-image="1" \
      org.opendesign.agent-uid="${OD_AGENT_UID}" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.title="Design Loom agent image"

ENV HOME=/home/od \
    PATH=/od/bin:/od/agents/bin:/usr/local/bin:/usr/bin:/bin \
    OD_ISOLATION=kubernetes \
    NODE_ENV=production
USER od
WORKDIR /home/od
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
