#!/usr/bin/env bash
# The monthly 13-month id swap, run by analytics-rekey.timer as the deploy user. By hand:
#
#   rekey.sh --dry-run               do it all, print the counts, roll back
#   rekey.sh                         do it
#   rekey.sh --cutoff 2025-11-01T00:00:00Z [--dry-run]
#
# The SQL is analytics/sql/rekey-aged-installs.sql; its header says what moves and why the
# counts cannot change (it refuses to commit if one does). A failure is reported to the backup's
# healthchecks.io check only when ANALYTICS_HEALTHCHECKS_PING_URL is set. It is unset for now
# (analytics/README.md, "First stand-up", step 8), so a failed swap raises no alarm and shows
# only in this unit's journal (analytics/README.md, "Checking the timers").
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$script_dir/lib.sh"

dry_run=false
cutoff=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=true; shift ;;
    --cutoff) cutoff="${2:?--cutoff needs a timestamp}"; shift 2 ;;
    *) echo "usage: rekey.sh [--dry-run] [--cutoff <timestamp>]" >&2; exit 2 ;;
  esac
done
case "$cutoff" in
  ''|[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*) ;;
  *) fail "--cutoff must be an ISO timestamp such as 2025-11-01T00:00:00Z" ;;
esac

ping_url="$(env_value ANALYTICS_HEALTHCHECKS_PING_URL)"
ping_healthchecks() {
  [ -n "$ping_url" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null --data-binary "${2:-}" "$ping_url${1}" || log "healthchecks ping $1 failed"
}
finish() {
  local exit_code=$?
  if [ "$exit_code" -ne 0 ] && [ "$dry_run" = false ]; then
    ping_healthchecks /fail "monthly id swap failed (exit $exit_code); nothing was committed"
  fi
}
trap finish EXIT

log "id swap: dry_run=$dry_run cutoff=${cutoff:-default}"
output="$(compose_jobs jobs psql -X -v ON_ERROR_STOP=1 -v dry_run="$dry_run" -v cutoff="$cutoff" -f /sql/rekey-aged-installs.sql)"
printf '%s\n' "$output"

if [ "$dry_run" = false ]; then
  # /log records the run on the check without counting as the nightly backup's success ping.
  ping_healthchecks /log "monthly id swap committed: $(printf '%s' "$output" | tail -n 3 | tr '\n' ' ')"
fi
