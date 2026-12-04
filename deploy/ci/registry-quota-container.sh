#!/bin/sh
# Harbor quota guard for the Node-less Docker CLI carrier (prepare:workspace).
# Runs the SAME deploy/ci/registry-quota.ts that build:registry-quota runs —
# same threshold, same "Harbor quota is insufficient" message the `!quota`
# veto in transient-patterns.tsv matches, same prune-then-recheck — inside the
# pinned Node carrier on the host Docker daemon this job already drives.
# The repository files the check reads (.gitlab-ci.yml and deploy/, for the
# digest pins retention must keep) travel over stdin; credentials travel by
# environment NAME (`docker run -e NAME`), never as values in argv.
#
#   sh deploy/ci/registry-quota-container.sh <node-image> <required-gib>
#
# The release line comes from CI_COMMIT_BRANCH (cross-checked with
# DESIGN_LOOM_LINE), so both are passed by name: without them the checker could
# not tell which line's repositories it may prune.
#
# Exit 1 when the check says the quota is insufficient, or when it cannot
# determine the release line (a misconfigured pipeline, not an outage). Any other
# failure to run it (image pull, Docker, network) is logged and does not block
# the push: Harbor still enforces the limit, and the push's own error is vetoed.
set -u
image=$1
gib=$2
out=$(mktemp "${TMPDIR:-/tmp}/ci-quota.XXXXXX")
trap 'rm -f "$out"' EXIT
# Keep this file list a superset of pinSourceFiles() in deploy/ci/image-pins.ts
# (.gitlab-ci.yml plus pin-bearing files under deploy/): retention keeps only
# the digests it can see, so a pin source left out here could be pruned.
tar -cf - .gitlab-ci.yml deploy | docker run --rm -i \
  -e RELEASE_CI_REGISTRY_USER -e RELEASE_CI_REGISTRY_PASSWORD -e HARBOR_URL -e HARBOR_PROJECT \
  -e CI_API_V4_URL -e CI_PROJECT_ID -e CI_JOB_TOKEN -e REGISTRY_RETENTION_GITLAB_TOKEN \
  -e CI_COMMIT_BRANCH -e DESIGN_LOOM_LINE \
  --entrypoint sh "$image" \
  -c 'mkdir -p /tmp/od-quota && tar -xf - -C /tmp/od-quota && cd /tmp/od-quota && exec node deploy/ci/registry-quota.ts --require-gib "$0"' "$gib" \
  > "$out" 2>&1
status=$?
cat "$out"
[ "$status" -eq 0 ] && exit 0
if grep -q 'Harbor quota is insufficient' "$out"; then exit 1; fi
if grep -q 'Release line unknown' "$out"; then exit 1; fi
echo "registry quota check unavailable (exit $status); not blocking the push"
exit 0
