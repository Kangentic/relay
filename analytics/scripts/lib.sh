# shellcheck shell=bash
# Shared by every script under analytics/ that runs on the box. Sourced, never executed.
#
# Everything here is scoped to the `analytics` compose project and /opt/analytics. Nothing in it
# may name the relay's project (`compose`), /opt/relay, or a host-wide Docker cleanup such as
# `docker image prune`: the relay's rollback depends on images that cleanup would remove.

: "${ANALYTICS_ROOT:=/opt/analytics}"
: "${ANALYTICS_ENV_FILE:=$ANALYTICS_ROOT/.env}"
: "${ANALYTICS_COMPOSE_FILE:=$ANALYTICS_ROOT/src/analytics/compose.yml}"
: "${ANALYTICS_SECRETS_DIR:=$ANALYTICS_ROOT/secrets}"
: "${ANALYTICS_STATE_DIR:=$ANALYTICS_ROOT/state}"
export ANALYTICS_SECRETS_DIR

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

# Reads one KEY=value line from the analytics .env without sourcing the file, so a value can
# never run as shell. Prints the second argument when the key is absent or empty.
env_value() {
  local key="$1" fallback="${2:-}" value
  value="$(sed -n "s/^${key}=//p" "$ANALYTICS_ENV_FILE" 2>/dev/null | tail -n 1)"
  printf '%s' "${value:-$fallback}"
}

compose() {
  docker compose --env-file "$ANALYTICS_ENV_FILE" -f "$ANALYTICS_COMPOSE_FILE" "$@"
}

# A one-shot container on the analytics network with its own 48 MiB cap (the `jobs` service),
# running as the calling user so the files it writes under the backup directory stay ours.
compose_jobs() {
  compose run --rm -T --no-deps --user "$(id -u):$(id -g)" "$@"
}

data_dir() {
  env_value ANALYTICS_DATA_DIR /mnt/analytics
}

storage_box_ssh() {
  local user host
  user="$(env_value STORAGE_BOX_USER)"
  host="$(env_value STORAGE_BOX_HOST)"
  [ -n "$user" ] && [ -n "$host" ] || fail "STORAGE_BOX_USER and STORAGE_BOX_HOST must be set in $ANALYTICS_ENV_FILE"
  # -n: never read stdin. backup.sh calls this inside a `while read` loop over a listing, and
  # without it the first `rm` swallowed the rest of the listing (measured: one of two expired
  # dumps removed).
  ssh -n -p 23 \
    -i "$ANALYTICS_SECRETS_DIR/storagebox_ed25519" \
    -o UserKnownHostsFile="$ANALYTICS_SECRETS_DIR/storagebox_known_hosts" \
    -o StrictHostKeyChecking=yes \
    -o BatchMode=yes \
    -o ConnectTimeout=20 \
    "$user@$host" "$@"
}

storage_box_scp() {
  scp -P 23 -q \
    -i "$ANALYTICS_SECRETS_DIR/storagebox_ed25519" \
    -o UserKnownHostsFile="$ANALYTICS_SECRETS_DIR/storagebox_known_hosts" \
    -o StrictHostKeyChecking=yes \
    -o BatchMode=yes \
    -o ConnectTimeout=20 \
    "$@"
}

storage_box_target() {
  printf '%s@%s' "$(env_value STORAGE_BOX_USER)" "$(env_value STORAGE_BOX_HOST)"
}
