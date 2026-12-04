# Build manually with build:validate-image; see deploy/ci/README.md for pinning.
FROM registry.example.test/ci/design-loom-ci-node@sha256:c83040f7e24bacea68e58a0b96a484ba430bf24abb2973eab7ba4701144b7b63
COPY deploy/ci/configure-debian-mirror.ts /tmp/configure-debian-mirror.ts
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    node /tmp/configure-debian-mirror.ts && rm /tmp/configure-debian-mirror.ts && \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && apt-get install -y --no-install-recommends \
      git python3 make g++ ca-certificates chromium fonts-liberation fonts-noto-cjk zstd && \
    rm -rf /var/lib/apt/lists/* && \
    ln -sf /usr/bin/chromium /usr/bin/chromium-browser && \
    printf '%s\n' 'CHROMIUM_FLAGS="$CHROMIUM_FLAGS ${CHROMIUM_USER_FLAGS:-}"' > /etc/chromium.d/design-loom
ENV OD_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV CHROMIUM_USER_FLAGS="--no-sandbox --disable-gpu --disable-dev-shm-usage"
