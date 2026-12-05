#!/usr/bin/env bash
# The nightly backup, run by analytics-backup.timer as the deploy user. By hand:
#
#   /opt/analytics/src/analytics/scripts/backup.sh
#
# 1. pg_dump (custom format) from the `jobs` container into the volume's backups directory.
# 2. pg_restore --list over the file, so a truncated dump fails here and not on restore day.
# 3. Copies it to the Hetzner Storage Box (SSH on port 23), under a temporary name first.
# 4. Keeps 28 days on the Storage Box and the newest two on the volume. Short on purpose: a
#    deleted install, and the 13-month id swap, are gone from every backup within 28 days.
# 5. Fails when the volume or the root disk is more than 80% full.
# 6. Pings healthchecks.io (start, then success or failure with the reason) when
#    ANALYTICS_HEALTHCHECKS_PING_URL is set. It is unset for now (analytics/README.md, "First
#    stand-up", step 8), so nothing alarms on any of the above, nor on the timer no longer
#    firing: they show only in `systemctl list-timers` and this unit's journal
#    (analytics/README.md, "Checking the timers").
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$script_dir/lib.sh"

: "${BACKUP_RETENTION_DAYS:=28}"
: "${BACKUP_LOCAL_KEEP:=2}"
: "${DISK_FAIL_PERCENT:=80}"
remote_directory=umami

ping_url="$(env_value ANALYTICS_HEALTHCHECKS_PING_URL)"
ping_healthchecks() {
  [ -n "$ping_url" ] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null --data-binary "${2:-}" "$ping_url${1}" || log "healthchecks ping ${1:-success} failed"
}

# Any non-zero exit, from a failed command or from fail(), reports the step it died in.
current_step="starting"
finish() {
  local exit_code=$?
  if [ "$exit_code" -ne 0 ]; then
    ping_healthchecks /fail "backup failed while $current_step (exit $exit_code)"
  fi
}
trap finish EXIT

ping_healthchecks /start

current_step="checking the volume"
backup_directory="$(data_dir)/backups"
mountpoint -q "$(data_dir)" || fail "$(data_dir) is not mounted"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dump_name="umami-$stamp.dump"

current_step="dumping"
log "dumping to $backup_directory/$dump_name"
compose_jobs jobs pg_dump --format=custom --compress=6 --file="/backups/$dump_name.partial"
current_step="checking the dump"
compose_jobs jobs pg_restore --list "/backups/$dump_name.partial" > /dev/null
mv "$backup_directory/$dump_name.partial" "$backup_directory/$dump_name"
dump_bytes="$(stat -c %s "$backup_directory/$dump_name")"
log "dump ok: $dump_bytes bytes"

current_step="copying to the Storage Box"
target="$(storage_box_target)"
storage_box_ssh mkdir -p "$remote_directory"
storage_box_scp "$backup_directory/$dump_name" "$target:$remote_directory/$dump_name.partial"
storage_box_ssh mv "$remote_directory/$dump_name.partial" "$remote_directory/$dump_name"
log "copied to the Storage Box"
current_step="pruning old dumps"

# Retention by the timestamp in the name, never by mtime (an scp sets its own). Only names this
# script writes are ever deleted.
cutoff_stamp="$(date -u -d "$BACKUP_RETENTION_DAYS days ago" +%Y%m%dT%H%M%SZ)"
remote_removed=0
# Both listings are assignments, never a process substitution: bash drops a process substitution's
# exit status, so a failed listing would prune nothing behind a success ping. As an assignment it
# fails the run, and the /fail ping carries this step.
remote_listing="$(storage_box_ssh ls -1 "$remote_directory")"
while IFS= read -r remote_name; do
  case "$remote_name" in
    umami-????????T??????Z.dump|umami-????????T??????Z.dump.partial) ;;
    *) continue ;;
  esac
  remote_stamp="${remote_name#umami-}"
  remote_stamp="${remote_stamp%%.dump*}"
  if [[ "$remote_stamp" < "$cutoff_stamp" ]]; then
    storage_box_ssh rm "$remote_directory/$remote_name"
    remote_removed=$((remote_removed + 1))
  fi
done <<< "$remote_listing"
remaining_listing="$(storage_box_ssh ls -1 "$remote_directory")"
remote_count="$(printf '%s\n' "$remaining_listing" | grep -c '^umami-.*\.dump$' || true)"
log "Storage Box: $remote_count dumps kept, $remote_removed older than $BACKUP_RETENTION_DAYS days removed"

find "$backup_directory" -maxdepth 1 -name 'umami-*.dump.partial' -mmin +60 -delete
mapfile -t local_dumps < <(find "$backup_directory" -maxdepth 1 -name 'umami-*.dump' -printf '%f\n' | sort -r)
for old_dump in "${local_dumps[@]:$BACKUP_LOCAL_KEEP}"; do
  rm -f "$backup_directory/$old_dump"
done

current_step="checking disk use"
disk_report=""
disk_full=false
for mount_path in "$(data_dir)" /; do
  used_percent="$(df --output=pcent "$mount_path" | tail -n 1 | tr -dc '0-9')"
  disk_report="$disk_report $mount_path=${used_percent}%"
  if [ "$used_percent" -gt "$DISK_FAIL_PERCENT" ]; then
    disk_full=true
  fi
done
summary="dump $dump_name ($dump_bytes bytes), $remote_count on the Storage Box, disk$disk_report"
if [ "$disk_full" = true ]; then
  current_step="finding disk over ${DISK_FAIL_PERCENT}% ($summary)"
  fail "disk over ${DISK_FAIL_PERCENT}%:$disk_report"
fi

ping_healthchecks "" "$summary"
log "$summary"
