#!/usr/bin/env bash
set -euo pipefail

role=$1
release_tag=${RELEASE_VERSION:-}
case "$role" in
  daemon) recipe=deploy/Dockerfile; target=(--target multi-user --build-arg "RELEASE_APP_VERSION=${release_tag#v}") ;;
  hub) recipe=deploy/od-hub/Dockerfile; target=() ;;
  agent) recipe=deploy/agent-image/Dockerfile; target=() ;;
  *) echo "Unknown image role $role" >&2; exit 1 ;;
esac

image="design-loom-$role:$GITHUB_SHA"
docker build --platform linux/amd64 \
  --file "$recipe" "${target[@]}" \
  --build-arg BUNDLE_SOURCE=source \
  --build-arg "GIT_SHA=$GITHUB_SHA" \
  --label "org.opencontainers.image.source=$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" \
  --label "org.opencontainers.image.revision=$GITHUB_SHA" \
  --tag "$image" .

test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64
case "$role" in
  daemon)
    docker run --rm --entrypoint /bin/sh "$image" -ec \
      'test -s apps/daemon/dist/cli.js && test -s apps/web/out/index.html && kubectl version --client'
    ;;
  hub)
    docker run --rm --entrypoint /bin/sh "$image" -ec \
      'test -s tools/od-hub/dist/index.mjs'
    ;;
  agent)
    docker run --rm --entrypoint /bin/sh "$image" -ec \
      'codex --version && claude --version && cursor-agent --version'
    ;;
esac
