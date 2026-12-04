#!/usr/bin/env bash
# Deletes every row tied to one install. See analytics/README.md, "Deleting one install".
#
#   delete-install.sh --dry-run <install-id>    print what would go, change nothing
#   delete-install.sh <install-id>              delete it
#
# The install id is what the user reads out of the desktop app's Settings > Privacy tab: 32 hex
# characters. Umami stores it as the session's distinct id (at most 50 characters), and the
# mobile app's id may take another shape, so anything up to 50 letters, digits, dot, dash,
# underscore or colon is accepted. The value only ever reaches SQL as a quoted psql variable.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$script_dir/lib.sh"

dry_run=false
if [ "${1:-}" = --dry-run ]; then
  dry_run=true
  shift
fi
install_id="${1:-}"
if ! [[ "$install_id" =~ ^[A-Za-z0-9._:-]{8,50}$ ]]; then
  echo "usage: delete-install.sh [--dry-run] <install-id>" >&2
  exit 2
fi

log "deleting install ${install_id:0:6}... (dry_run=$dry_run)"
compose_jobs jobs psql -X -v ON_ERROR_STOP=1 -v dry_run="$dry_run" -v install_id="$install_id" -f /sql/delete-install.sql
