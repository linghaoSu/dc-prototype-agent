#!/bin/sh
# Run a CI test command as the unprivileged `node` user of the workspace image.
#
# The Docker executor starts the job as root, and root ignores file modes, so
# every test that makes a file unreadable or a directory read-only to provoke
# EACCES passes vacuously or breaks in its cleanup (pipeline 462896: xai tokens,
# project-design-system-copy, stale-catalogue-edit, project-file-version-routes).
# Production daemons do not run as root either.
#
#   sh deploy/ci/run-as-node.sh <command> [args...]
#
# /app stays root-owned (a recursive chown would double the image's layers);
# only the few paths a test run writes inside the tree are handed to `node`:
# the Vite/Vitest caches (`node_modules/.vite`). Everything else a test writes
# goes to os.tmpdir(). pnpm is a Corepack shim whose cache lives under root's
# HOME, so a private copy is prepared for `node` (no network download at job
# time). Without `setpriv`/`runuser` the command still runs, as root, with a
# loud notice — a missing tool must not silently hide the whole lane.
set -eu
user=node
if ! id "$user" >/dev/null 2>&1; then useradd --create-home --uid 1000 "$user"; fi
home=$(getent passwd "$user" | cut -d: -f6)
mkdir -p "$home"
chown "$user" "$home"

for dir in node_modules/.vite apps/daemon/node_modules/.vite apps/web/node_modules/.vite; do
  mkdir -p "$dir"
  chown -R "$user" "$dir"
done

corepack_src=${COREPACK_HOME:-${HOME:-/root}/.cache/node/corepack}
corepack_dst=/tmp/od-corepack-$user
if [ -d "$corepack_src" ]; then
  if [ ! -d "$corepack_dst" ]; then
    cp -a "$corepack_src" "$corepack_dst"
    chown -R "$user" "$corepack_dst"
  fi
else
  echo "run-as-node: no Corepack cache at $corepack_src; pnpm may try to download itself" >&2
fi
# tests/setup.ts builds the daemon CLI into the root-owned tree when it is missing.
[ -f apps/daemon/dist/cli.js ] || echo "run-as-node: apps/daemon/dist/cli.js is missing; the daemon test setup cannot build it as $user" >&2

if command -v setpriv >/dev/null 2>&1; then
  echo "run-as-node: running as $user (uid $(id -u "$user")) via setpriv" >&2
  exec setpriv --reuid="$user" --regid="$user" --init-groups \
    env HOME="$home" USER="$user" LOGNAME="$user" COREPACK_HOME="$corepack_dst" "$@"
elif command -v runuser >/dev/null 2>&1; then
  echo "run-as-node: running as $user (uid $(id -u "$user")) via runuser" >&2
  exec runuser -p -u "$user" -- \
    env HOME="$home" USER="$user" LOGNAME="$user" COREPACK_HOME="$corepack_dst" "$@"
fi
echo "run-as-node: neither setpriv nor runuser is available; running as uid $(id -u) (file-mode tests will not be meaningful)" >&2
exec "$@"
