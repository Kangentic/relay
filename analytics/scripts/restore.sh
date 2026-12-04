#!/usr/bin/env bash
# Restores the Umami database from a nightly dump. See analytics/README.md, "Backup and restore".
#
#   restore.sh --check [dump-name]   restore into a scratch database, compare its row counts with
#                                    the dump's own, drop it. Live data is untouched.
#   restore.sh --live [dump-name]    replace the live database with the dump. Stops Umami (and the
#                                    tunnel) for the duration, then starts them again, also when
#                                    a step fails.
#
# dump-name is a file name such as umami-20261204T031700Z.dump. Without it, the newest dump on
# the Storage Box. A dump already on the volume is used as is; otherwise it is fetched first.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$script_dir/lib.sh"

mode="${1:-}"
dump_name="${2:-}"
case "$mode" in
  --check|--live) ;;
  *) echo "usage: restore.sh --check|--live [umami-YYYYMMDDTHHMMSSZ.dump]" >&2; exit 2 ;;
esac

backup_directory="$(data_dir)/backups"
mountpoint -q "$(data_dir)" || fail "$(data_dir) is not mounted"

if [ -z "$dump_name" ]; then
  dump_name="$(storage_box_ssh ls -1 umami | grep -E '^umami-[0-9]{8}T[0-9]{6}Z\.dump$' | sort | tail -n 1 || true)"
  [ -n "$dump_name" ] || fail "no dumps on the Storage Box"
fi
case "$dump_name" in
  umami-????????T??????Z.dump) ;;
  *) fail "not a dump name this job writes: $dump_name" ;;
esac

if [ ! -s "$backup_directory/$dump_name" ]; then
  log "fetching $dump_name from the Storage Box"
  storage_box_scp "$(storage_box_target):umami/$dump_name" "$backup_directory/$dump_name.partial"
  mv "$backup_directory/$dump_name.partial" "$backup_directory/$dump_name"
fi
compose_jobs jobs pg_restore --list "/backups/$dump_name" > /dev/null
log "dump $dump_name reads cleanly"

# Every table's exact row count, one "table count" line each, from whichever database PGDATABASE
# names. Compared before and after, so a restore that silently lost a table fails loudly.
count_rows() {
  compose_jobs -e PGDATABASE="$1" jobs psql -X -At -v ON_ERROR_STOP=1 -c "
    SELECT string_agg(format('SELECT %L || '' '' || count(*) FROM public.%I', table_name, table_name), ' UNION ALL ' ORDER BY table_name)
    FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'" \
  | compose_jobs -e PGDATABASE="$1" jobs psql -X -At -v ON_ERROR_STOP=1 \
  | sort
}

if [ "$mode" = --check ]; then
  scratch_database=umami_restore_check
  compose_jobs jobs psql -X -q -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE IF EXISTS $scratch_database" -c "CREATE DATABASE $scratch_database"
  compose_jobs jobs pg_restore --no-owner --no-privileges --exit-on-error --single-transaction -d "$scratch_database" "/backups/$dump_name"
  restored_counts="$(count_rows "$scratch_database")"
  compose_jobs jobs psql -X -q -v ON_ERROR_STOP=1 -d postgres -c "DROP DATABASE $scratch_database"
  # Compared with the live database, which holds the same rows plus whatever arrived since the
  # dump: a restored count at or a little under the live one is right, a table at zero is not.
  live_counts="$(count_rows umami)"
  printf '%-28s %12s %12s\n' table restored live
  join -a 1 -a 2 -e 0 -o '0,1.2,2.2' <(printf '%s\n' "$restored_counts") <(printf '%s\n' "$live_counts") \
    | while read -r table_name restored_count live_count; do
        printf '%-28s %12s %12s\n' "$table_name" "$restored_count" "$live_count"
      done
  log "check restore of $dump_name done; the scratch database is dropped"
  exit 0
fi

# --live
# Worked out before the stop, so a restart from the exit trap below starts the same services with
# the same label hash as the success path.
ANALYTICS_LABELS_SHA="$(sha256sum "$script_dir/../umami/en-GB.json" | cut -c1-64)"
export ANALYTICS_LABELS_SHA
services=(umami)
if [ -s "$ANALYTICS_SECRETS_DIR/tunnel-token" ]; then
  services+=(tunnel)
fi

# An EXIT trap, not ERR: every step below runs inside a function (compose_jobs, count_rows), and
# bash runs no ERR trap for a failure inside a function unless errtrace is on, so an ERR trap here
# never fired. Whatever failed, the database is whole: --single-transaction leaves it either as it
# was or fully restored. So Umami comes back up either way, on whichever of the two it holds.
restore_committed=false
restart_after_failure() {
  local exit_code=$?
  [ "$exit_code" -ne 0 ] || return 0
  if [ "$restore_committed" = true ]; then
    log "the dump was restored, but a later step failed (exit $exit_code); starting ${services[*]} again"
  else
    log "the dump was not restored (exit $exit_code), so the live database is unchanged; starting ${services[*]} again"
  fi
  compose up -d "${services[@]}" || log "could not start ${services[*]}; run /opt/analytics/src/analytics/deploy/deploy.sh"
}
trap restart_after_failure EXIT

log "stopping umami and the tunnel"
compose stop umami tunnel
compose_jobs jobs pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error --single-transaction -d umami "/backups/$dump_name"
restore_committed=true
log "restored $dump_name"
count_rows umami

ANALYTICS_READER_PASSWORD="$(env_value ANALYTICS_READER_PASSWORD)"
export ANALYTICS_READER_PASSWORD
if [ -n "$ANALYTICS_READER_PASSWORD" ]; then
  compose_jobs -e ANALYTICS_READER_PASSWORD jobs psql -q -v ON_ERROR_STOP=1 -f /sql/reader-role.sql
fi

compose up -d "${services[@]}"
trap - EXIT
log "started ${services[*]}; check health with: docker ps --filter label=com.docker.compose.project=analytics"
