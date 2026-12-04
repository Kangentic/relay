#!/bin/sh
# Forced command for the analytics CI deploy key. Installed root-owned at
# /opt/analytics/bin/ci-deploy-wrapper.sh by infra/hetzner/provision.sh (or by hand, per
# analytics/README.md), and named by that key's authorized_keys line:
#
#   command="/opt/analytics/bin/ci-deploy-wrapper.sh",no-port-forwarding,no-agent-forwarding,no-pty <key>
#
# A deploy never updates this file, so a compromised analytics pipeline cannot rewrite its own
# leash. It is the relay's wrapper (infra/hetzner/cloud-init.yaml) cut down to what analytics
# needs: /opt/relay is not named anywhere below. The leash is which commits can run, not what
# they can do. deploy.sh runs as the deploy user, which the relay shares (docker group,
# passwordless sudo), so what keeps a deploy off the relay is that it can only run a commit on
# main, which is reviewed, or one an operator already put in the clone.
#
#   deploy <git-sha>
#     Checks out that exact commit in /opt/analytics/src and runs analytics/deploy/deploy.sh. The
#     commit must already be in the clone or be on origin's main.
#
#   write-secret <name>
#     Reads stdin and writes it to a fixed path from a four-entry allowlist, so this cannot
#     become a write-anywhere primitive. Delivers the .env and the files the analytics
#     containers and jobs read, none of which are ever committed.
set -eu
# Word-splitting $SSH_ORIGINAL_COMMAND below is intentional (it is how the shape gets parsed
# into positional arguments); -f disables pathname expansion first so an argument holding a
# glob character cannot expand against this directory's contents.
set -f
case "${SSH_ORIGINAL_COMMAND:-}" in
  "deploy "*)
    # shellcheck disable=SC2086
    set -- $SSH_ORIGINAL_COMMAND
    shift
    git_sha="${1:?missing git sha}"
    case "$git_sha" in
      *[!0-9a-f]*) echo "refused: deploy takes a full 40-character commit sha" >&2; exit 1 ;;
    esac
    if [ "${#git_sha}" -ne 40 ]; then
      echo "refused: deploy takes a full 40-character commit sha" >&2
      exit 1
    fi
    cd /opt/analytics/src
    # A commit the clone already holds (an operator can deliver one with a git bundle before it
    # reaches GitHub) needs no fetch. Anything else must arrive with origin's main. Fetching the
    # sha itself would take any commit GitHub serves, the head of a pull request from a fork
    # included, and run its deploy.sh here.
    if ! git cat-file -e "$git_sha^{commit}" 2>/dev/null; then
      git fetch --quiet origin main
      if ! git cat-file -e "$git_sha^{commit}" 2>/dev/null; then
        echo "refused: $git_sha is not on origin's main" >&2
        exit 1
      fi
    fi
    git checkout --quiet --detach "$git_sha"
    exec /opt/analytics/src/analytics/deploy/deploy.sh
    ;;
  "write-secret "*)
    # shellcheck disable=SC2086
    set -- $SSH_ORIGINAL_COMMAND
    shift
    name="${1:?missing secret name}"
    # The tunnel token is world-readable inside a 0700 directory: cloudflared runs as its
    # image's non-root user and reads the file through a bind mount, which the directory's
    # mode does not gate, while no other account on the host can reach the directory.
    case "$name" in
      env) dest=/opt/analytics/.env; mode=600 ;;
      tunnel-token) dest=/opt/analytics/secrets/tunnel-token; mode=644 ;;
      storagebox-key) dest=/opt/analytics/secrets/storagebox_ed25519; mode=600 ;;
      storagebox-known-hosts) dest=/opt/analytics/secrets/storagebox_known_hosts; mode=600 ;;
      *) echo "refused: unknown secret name '$name'" >&2; exit 1 ;;
    esac
    umask 077
    cat > "$dest.tmp"
    chmod "$mode" "$dest.tmp"
    mv "$dest.tmp" "$dest"
    ;;
  *)
    echo "refused: unrecognized command" >&2
    exit 1
    ;;
esac
