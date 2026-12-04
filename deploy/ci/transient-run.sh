#!/bin/sh
# POSIX port of deploy/ci/transient.ts for carriers without Node (the Docker CLI
# carrier used by prepare:workspace and build:images). Runs the command, streams
# its output, and when it fails with a signature from transient-patterns.tsv
# prints CI_TRANSIENT=<reason> and exits 75 so GitLab's retry:exit_codes
# retries the job. Any other failure keeps its exit code (75 becomes 1).
# Output is merged onto stdout, which the job log already does.
set -u
patterns="$(dirname "$0")/transient-patterns.tsv"
log=$(mktemp "${TMPDIR:-/tmp}/ci-transient.XXXXXX")
trap 'rm -f "$log" "$log.status"' EXIT
{ "$@" 2>&1; echo "$?" > "$log.status"; } | tee "$log"
status=$(cat "$log.status" 2>/dev/null || echo 1)
[ "$status" -eq 0 ] && exit 0
tab=$(printf '\t')
# `!reason` lines are vetoes (a real failure's signature), `?reason` lines are
# soft signatures that count only when no veto line matched; plain reasons are
# hard signatures that always count. Same rules as deploy/ci/transient.ts.
vetoed=
soft_vetoed=
# Vitest's `Failed Tests N` / `Failed Suites N` headers (one per package in a
# pnpm -r lane); a soft match counts only when every failure is a timeout.
failed_total=$(grep -oE 'Failed (Tests|Suites) [0-9]+' "$log" | awk '{ s += $3 } END { print s + 0 }')
has_header=$(grep -cE 'Failed (Tests|Suites) [0-9]+' "$log" || true)
while IFS="$tab" read -r reason regex; do
  case "$reason" in '!'*) ;; *) continue ;; esac
  if grep -Eq -- "$regex" "$log"; then vetoed=1; break; fi
done < "$patterns"
while IFS="$tab" read -r reason regex; do
  case "$reason" in
    ''|'#'*|'!'*) continue ;;
    '?'*)
      # Failed cases whose error is this signature: Vitest prints the FAIL
      # lines of every case that hit one error, then the message once, so the
      # FAIL lines are attributed to the first content line after them
      # (same rule as deploy/ci/transient.ts).
      soft_cases=$(awk -v re="$regex" '
        /CI_TRANSIENT/ { next }
        { line = $0; sub(/^[^ ]+ test: /, "", line) }
        line ~ /^ *(FAIL|×|✗|✖) +[^ ]/ { pending++; next }
        line ~ /^[ ⎯\[\]0-9\/]*$/ { next }
        { if ($0 ~ re) soft += (pending > 0 ? pending : 1); pending = 0 }
        END { print soft + 0 }' "$log")
      [ "$soft_cases" -eq 0 ] && continue
      if [ -n "$vetoed" ] || { [ "$has_header" -gt 0 ] && [ "$failed_total" -ne "$soft_cases" ]; }; then
        soft_vetoed=1
        continue
      fi
      reason=${reason#?} ;;
  esac
  if grep -Eq -- "$regex" "$log"; then
    echo "CI_TRANSIENT=$reason" >&2
    echo "transient: $1 failed ($status) with a known infrastructure signature; exiting 75 so GitLab retries the job" >&2
    exit 75
  fi
done < "$patterns"
[ -n "$soft_vetoed" ] && echo "transient: not retrying $1 ($status): a timing signature matched but the output holds a real failure" >&2
[ "$status" -eq 75 ] && exit 1
exit "$status"
