#!/usr/bin/env bash
# Brings the analytics project on the box to the checked-out commit. Run as the deploy user by
# /opt/analytics/bin/ci-deploy-wrapper.sh after it checks that commit out in /opt/analytics/src,
# which is what .github/workflows/analytics.yml does on every merge that touches analytics/.
# Idempotent: every step checks before it changes anything, so a first run on a box that only
# has the directories converges, and a re-run with nothing new is a no-op that ends healthy.
#
# Stays in its own lane. It drives compose project `analytics` only, and never:
#   - names project `compose`, a relay container, /opt/relay, or Caddy;
#   - prunes images, volumes or networks (the relay's rollback depends on old images);
#   - formats a disk (the volume is formatted once, by hand, per analytics/README.md);
#   - loads a module or writes a sysctl.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
analytics_dir="$(cd "$script_dir/.." && pwd)"
# shellcheck source=../scripts/lib.sh
. "$analytics_dir/scripts/lib.sh"

[ -f "$ANALYTICS_ENV_FILE" ] || fail "$ANALYTICS_ENV_FILE is missing; the analytics workflow writes it before deploying"
for required_key in ANALYTICS_DB_PASSWORD UMAMI_APP_SECRET; do
  [ -n "$(env_value "$required_key")" ] || fail "$required_key is empty in $ANALYTICS_ENV_FILE"
done

# 1. The Hetzner Volume. Postgres must never start on the root disk, so this refuses to go on
# unless the data directory is a mounted filesystem. compose.yml backs this up with
# create_host_path: false on the bind.
data_directory="$(data_dir)"
if ! mountpoint -q "$data_directory"; then
  if grep -qE "^[^#[:space:]]+[[:space:]]+${data_directory}[[:space:]]" /etc/fstab; then
    log "mounting $data_directory from /etc/fstab"
    sudo mount "$data_directory"
  fi
fi
mountpoint -q "$data_directory" || fail "$data_directory is not a mounted volume; see analytics/README.md, \"First stand-up\""
sudo install -d -m 0700 "$data_directory/postgres"
sudo install -d -m 0750 -o "$(id -u)" -g "$(id -g)" "$data_directory/backups"

# 2. The systemd timers for the nightly backup and the monthly id swap. Reloaded only when a
# unit file changed.
units_changed=false
for unit_path in "$analytics_dir"/systemd/*.service "$analytics_dir"/systemd/*.timer; do
  unit_name="$(basename "$unit_path")"
  if ! cmp -s "$unit_path" "/etc/systemd/system/$unit_name"; then
    sudo install -m 0644 "$unit_path" "/etc/systemd/system/$unit_name"
    units_changed=true
    log "installed $unit_name"
  fi
done
if [ "$units_changed" = true ]; then
  sudo systemctl daemon-reload
fi
for timer_path in "$analytics_dir"/systemd/*.timer; do
  sudo systemctl enable --now --quiet "$(basename "$timer_path")"
done

# 3. The label file's hash, so a changed file recreates the umami container (see compose.yml).
ANALYTICS_LABELS_SHA="$(sha256sum "$analytics_dir/umami/en-GB.json" | cut -c1-64)"
export ANALYTICS_LABELS_SHA

# 4. Pull and start. The tunnel starts only once its token has been delivered, so a first deploy
# can bring Umami up privately (setup.mjs then runs over an SSH port forward) before anything
# is public.
services=(db umami)
tunnel_token_file="$ANALYTICS_SECRETS_DIR/tunnel-token"
if [ -s "$tunnel_token_file" ]; then
  services+=(tunnel)
else
  log "no tunnel token at $tunnel_token_file yet; leaving the tunnel down"
fi
compose --profile jobs pull --quiet
compose up -d --remove-orphans "${services[@]}"

# 5. Health gate: every started service healthy (or, for the tunnel, which has no health check,
# running) within three minutes.
container_state() {
  local container_id
  container_id="$(compose ps -q "$1")"
  [ -n "$container_id" ] || { printf 'absent'; return; }
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_id"
}
deadline=$((SECONDS + 180))
while :; do
  all_ready=true
  for service in "${services[@]}"; do
    state="$(container_state "$service")"
    case "$state" in
      healthy|running) ;;
      *) all_ready=false ;;
    esac
  done
  [ "$all_ready" = true ] && break
  if [ "$SECONDS" -ge "$deadline" ]; then
    for service in "${services[@]}"; do
      log "$service: $(container_state "$service")"
    done
    compose logs --tail 40 "${services[@]}" >&2 || true
    fail "analytics did not become healthy within 180 s"
  fi
  sleep 3
done
log "healthy: ${services[*]}"

# 6. The read-only role, re-applied every time so a rotated password lands. The password reaches
# psql through the environment (psql's \getenv), never the command line, where ps would show it.
ANALYTICS_READER_PASSWORD="$(env_value ANALYTICS_READER_PASSWORD)"
export ANALYTICS_READER_PASSWORD
if [ -n "$ANALYTICS_READER_PASSWORD" ]; then
  compose_jobs -e ANALYTICS_READER_PASSWORD jobs psql -q -v ON_ERROR_STOP=1 -f /sql/reader-role.sql
  log "read-only role umami_reader applied"
else
  log "ANALYTICS_READER_PASSWORD is empty; skipping the read-only role"
fi

log "deployed $(git -C "$analytics_dir" rev-parse --short HEAD)"
