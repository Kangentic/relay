# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [Unreleased]

## [0.5.2] - 2026-12-07

**Deploy note:** the release's version bump in `package.json` trips the deploy's skip gate, so the
relay container is recreated once: live sessions drop and reconnect. Nothing else about the relay
changes. Operators: after a failed health gate, read the relay's log on the box, in
`/opt/relay/state/deploy-failure.log`, not in the run log.

### Changed

- **The analytics stack moved to its own repo, Kangentic/analytics.** `analytics/`, its two
  workflows (`analytics.yml`, `analytics-monitor.yml`) and its part of `infra/hetzner/provision.sh`
  (the analytics CI key line in the deploy user's `authorized_keys`, `/opt/analytics`, and the
  `analytics-data` volume mount) are gone from this repo. Kangentic/analytics now provisions and
  deploys the stack itself, as its own box user, and shares only the server with the relay
  (`infra/README.md`, "Analytics on the same box"). Nothing about the relay changes.

### Security

- **The box's address is treated as public, and the logs that still showed it are gone.** This
  repository is public, and so are its Actions logs, where GitHub masks only secrets. Until the
  2026-11-12 fix that masks it, every deploy printed the server's address in two steps' env
  blocks. The five run logs still live with it were deleted (logs only; the runs remain), but
  older ones were readable from July, so the runbook now says to treat the address as known: the
  firewall (80/443 to Cloudflare's ranges only) and key-only SSH are what protect the origin, and
  neither changes. `DEPLOY_SSH_USER` and `DEPLOY_SSH_PORT` stay variables, public by design:
  this repository already publishes both, and a secret would mask every "deploy" and "22" in
  the log.
- **A failed deploy keeps the relay's log on the box.** When the health gate failed,
  `scripts/deploy/deploy.sh` printed the failed container's last 200 log lines into the public
  deploy log. That container was serving real traffic, and a crash prints free text. The log now
  shows the container's status, exit code and health, and the lines go to
  `/opt/relay/state/deploy-failure.log` (mode 0600) on the box. This takes effect from the next
  release's deploy, which runs the new script. The box runs the `deploy.sh` of whatever ref it
  checks out, so a `workflow_dispatch` that passes an older `git_ref` (a rollback to a tag from
  before this release) still prints the old way if its gate fails.
- **`test/workflowExposure.test.ts` holds what a public log can show.** It fails when a workflow
  reads a variable outside its allowlist of public-by-design values (or the whole `vars`
  context), when `infra/README.md`'s tables give a secret or variable a different kind or
  environment from the one the workflow reads it as, when a workflow or deploy script traces its
  commands (`set -x`, `bash -x`, `ssh -v`), when `deploy.sh` sends a container log anywhere but
  its file on the box, and when `deploy.yml` stops masking the address before it becomes a step
  output. Ported from the same check in Kangentic/analytics, which shares the box.
- **The runbooks no longer tell anyone to SSH to a public hostname.** Both are proxied and refuse
  SSH, so the runbooks name `<box>` instead and say to keep both records proxied.

## [0.5.1] - 2026-12-04

**Deploy note:** the release's version bump in `package.json` trips the deploy's skip gate, so the
relay container is recreated once: live sessions drop and reconnect. Nothing else about the relay
changes. The analytics stack in `analytics/` is not part of the relay's image or its deploy: it is
already running on the box, and this release does not restart it.

### Added

- **Umami analytics on the relay box, behind a memory fence (`analytics/`).** Kangentic's own
  usage analytics (desktop, kangentic.com, mobile) as a separate compose project: the stock Umami
  3.5.1 image and Postgres 17, pinned by digest, hard-capped with no swap (Umami 320 MiB, Postgres
  192 MiB, cloudflared 48 MiB) and first in line for the kernel's OOM killer, reached only through
  its own Cloudflare Tunnel, with Postgres on a Hetzner Volume. A fixed session salt, so an
  install is one user across months rather than one per month. Nightly `pg_dump` to a Storage Box
  with 28-day retention, a monthly job that moves events older than 13 months off their install
  and visitor ids without changing a count, a delete-one-install script, a read-only SQL role, and Umami's MCP
  endpoint behind a view-only key. Its own workflow (`analytics.yml`, path-filtered) checks and
  deploys it through its own forced-command CI key, so a relay deploy never restarts it and the
  reverse. Nothing under `src/`, `infra/compose/` or the relay's image changes; the relay's next
  release is unaffected. Runbook and measurements: `analytics/README.md`.
- **The monitor reports a relay restart that no deploy explains.** Until now it asserted only
  `uptimeSeconds > 0`, so a crash, an OOM kill or a host reboot that `restart: unless-stopped`
  recovered from read as a healthy relay. `scripts/deploy/restart-check.mjs` turns the uptime into
  a start time and passes it only when it falls inside a `production` deployment's window (a
  rollback included) or an earlier run already judged it. Anything else files a
  `Relay restarted outside a deploy` issue, or comments on the open one, once per restart. It does
  not lean on the schedule, which GitHub ran every 4 to 9 hours in November 2026 rather than every
  30 minutes, and it does not lean on Sentry, which never hears about an OOM kill. Triage is in
  `infra/README.md`, "Relay restarted outside a deploy". It lives in the workflow, so it took
  effect on merge with no release.
- **`scripts/deploy/sentry-verify.mjs`: proof that crash reporting works on the hosted box.** Piped
  into a second process inside the serving container, it dies of an uncaught exception carrying
  slot-shaped and IP-shaped canaries, so one real event travels the relay's own image, environment
  and egress to Sentry without touching the relay process. The recipe, and what to check on the
  stored event, is in `infra/README.md`, "Verifying crash reporting".

### Fixed

- **A `/metricz` missing a field the monitor checks passed it.** A missing `uptimeSeconds`,
  `activeConnections` or `rssBytes` read as `null`, and the numeric shell test on it errored inside
  an `if`, which counts as false. Each must now be a whole number or the run fails.

## [0.5.0] - 2026-11-21

**Deploy note:** the release's version bump in `package.json` trips the deploy's skip gate, so the
relay container is recreated once: live sessions drop and reconnect, and the relay's in-container
trace log is wiped. The image grows by about 100 MB (see Changed). Both new features are inert
until something opts in: `&dial=` does nothing until a client sends it, and crash reporting does
nothing until `SENTRY_DSN` is set, which on the hosted instance means the `RELAY_SENTRY_DSN`
production secret. Self-hosters on Node 21 or 22.0 to 22.11 must move to a supported Node before
installing from source (see Changed); the Docker image is unaffected.

### Added

- **Crash reporting to Sentry, off unless `SENTRY_DSN` is set.** Until now a crash printed a stack
  into a rotating container log, `restart: unless-stopped` brought the relay back, and the monitor
  (which only asserts `uptimeSeconds > 0`) passed a crash-restart loop silently. With a DSN the
  relay reports an uncaught exception or unhandled rejection, plus five operator-actionable errors
  (the `/admin` data route failing, the history store disabling itself, runaway history
  compaction, a failed shutdown, a crashed upgrade handler), each capped at one an hour. Every
  event is rebuilt from an allowlist and never carries a request URL, header, slot id or IP. The
  relay still dies exactly as it would without a DSN, after at most 2 s spent sending; a test
  compares the two deaths in real child processes. Unset, `@sentry/node` is never imported.
  `SENTRY_ENVIRONMENT` (default `production`) names the environment. The hosted instance reads its
  DSN from the new `RELAY_SENTRY_DSN` production secret; unset, it stays off.
- **`&dial=`: a per-dial correlation id, and one relay log line per dial.** A client may add
  `dial=<16 lowercase hex>`, an id it mints at random per dial attempt and records in its own error
  reports. The relay then writes exactly one line for that dial: `dial rejected` when its upgrade is
  refused (reason, HTTP status or admission close code, timings), or `dial closed` when its
  connection ends (close code, whether it paired, timings, and `teardownCause`, the relay's own
  reason for ending it). Search the log for the client's id to find its dial. `teardownCause` is
  what separates a keepalive reap or a probe eviction from a client that vanished, since all three
  read as 1006. Until now a rejected upgrade wrote nothing at all.
  - Like `role`, the id is advisory and cannot reject: anything but the exact shape is ignored, and
    so is an id found inside the dial's own slot. It is not derived from the slot, the two peers of
    a pair mint different ids, and it never reaches a metric.
  - The lines are gated on the client's id, not on `CONNECTION_TRACE`, so they outlive the latency
    investigation and a client that sends no id writes nothing. With the trace on, its line carries
    the same id as `clientDialId`.
  - **`DIAL_LOG_MAX_PER_MIN`** (default `600`, `0` is off) caps both lines process-wide. Lines past
    it are dropped and counted in `dialLogSuppressedTotal` on `/metricz` and
    `relay_dial_log_suppressed_total` on `/metrics`.
  - Inert until the desktop and mobile clients send the parameter. The log holds about a week (less
    with the trace on) and every relay recreate wipes it, so this only correlates recent dials.

### Changed

- **`@sentry/node` is the relay's second runtime dependency**, alongside `ws`, chosen over a
  hand-rolled envelope client so reporting tracks upstream fixes. It is loaded only with a DSN, but
  its tree ships in the image either way: the image grows from 327 MB to 425 MB, and it includes the
  `sentry` CLI package under the source-available `FSL-1.1-Apache-2.0`, pulled in by
  `@sentry/bundler-plugins` and never loaded by the relay (README, "Open-core and licensing").
- **Supported Node narrowed to `^20.19.0 || ^22.13.0`**, from `>=20 <23`. `.npmrc` makes the
  range a hard install failure, and `@sentry/node` refuses Node below 20.19, Node 21, and 22.0 to
  22.11, so the old range let an install start and then fail on the dependency. A dev dependency
  already refused 22.12. CI (20.20.2 and current 22) and the image (`node:22-bookworm-slim`) are
  inside the new range. `test/engines.test.ts` now fails when a dependency narrows it again.

### Security

- **One request could stop the relay process.** A request target that `new URL` cannot parse,
  such as the absolute form `GET http://localhost:99999/ HTTP/1.1` or an unclosed IPv6 bracket,
  threw inside the synchronous HTTP request listener, which is an uncaught exception, so any client
  that reached the relay directly could end the process (Docker restarted it). On the upgrade path
  the same target reached the "upgrade handler failed" catch. Both now answer 400. Measured
  against the 0.4.2 image: one direct request ended the process, while behind a plain Caddy 2.8.4
  `reverse_proxy` the relay survived, because Caddy forwards the target in origin form and rejects
  the unclosed bracket itself. The hosted origin accepts only Cloudflare's ranges and routes by
  hostname, so it was most likely never reachable this way; a self-hosted relay exposed directly
  was.

## [0.4.2] - 2026-11-12

**Deploy note:** the deploy writes one host file through `deploy.sh` (`sudo -n`),
`/etc/systemd/system/docker-.scope.d/90-kangentic-relay.conf`, and runs `systemctl daemon-reload`
once, which re-applies the relay's no-swap limit to the running container. The release's version bump
in `package.json` still trips the deploy's skip gate, so the relay container is recreated once: live
sessions drop and reconnect, and the relay's in-container trace log is wiped (export it first, see
`docs/latency.md`, "Taking the after measurements"). Caddy is not recreated and nothing needs
operator action.

### Added

- **`scripts/originLegStalls.mjs`: the origin leg measured over every real dial, not a probe.** It
  reads an export of the relay's `CONNECTION_TRACE` lines, dates each dial at the edge by its CF-Ray,
  and reports the time it spent between Cloudflare's edge and the relay, by day and colo, grouped
  into episodes. Over the week to 2026-11-12 it found 1.87% of 136,000 dials over 1 s on that leg,
  in bursts across 6 to 17 colos at once while the relay and host stayed idle. Results and the
  decisions taken on them are in `docs/latency.md`, "Results, 2026-11-12".

### Fixed

- **The relay container's no-swap limit survives a systemd reload.** 0.4.0 set `memswap_limit` equal
  to `mem_limit`, and runc wrote `memory.swap.max=0` into the container's cgroup, but systemd's own
  record of the container scope kept `MemorySwapMax=infinity`. The next `daemon-reload` from
  unattended upgrades put it back to `max`: production read 0 on 2026-10-30 and `max` on
  2026-11-12, on the same container, with swap use still 0. `deploy.sh` and `cloud-init.yaml` now
  install a systemd drop-in that makes `MemorySwapMax=0` systemd's own setting for every container
  scope on the box, Caddy included. Reproduced and verified on the box with throwaway units first.

### Security

- **The deploy log no longer prints the origin server's address.** The deploy job resolved the box's
  IP and printed it in two steps' environment blocks in the public run log. It is now masked as soon
  as it is resolved. Past runs still show it. Ports 80 and 443 accept only Cloudflare's ranges, so
  the address alone does not bypass Cloudflare.

## [0.4.1] - 2026-10-27

**Deploy note:** no source change. The deploy recreates the relay container once, so live sessions
drop and reconnect. Caddy is not recreated and nothing needs operator action.

### Security

- **The image is rebuilt on Node 22.23.4**, which carries the fixes from the
  [October 2026 Node.js security releases](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
  v0.4.0 was built before `node:22-bookworm-slim` moved to 22.23.4, so production ran Node 22.23.3
  until this release. Exposure was low: the relay never calls `dns.resolve`, never decompresses
  incoming data, and its only outgoing request is the optional admission webhook.

## [0.4.0] - 2026-10-07

**Deploy note:** this release changes the Caddy service's definition (directory mounts, an explicit
`--config`, two sysctls, a pinned image), so its deploy recreates Caddy once, just before the relay
recreate. It also changes two host settings through `deploy.sh` (`sudo -n`): it loads the `tcp_bbr`
kernel module and adds `bbr` to `net.ipv4.tcp_allowed_congestion_control`, persisting them in
`/etc/modules-load.d/kangentic-relay.conf` and `/etc/sysctl.d/90-kangentic-relay.conf`, then starts
a throwaway container with Caddy's image and BBR sysctl that also adapts the new `Caddyfile.prod`. If
any step fails, the deploy stops before touching Caddy. Live
sessions drop twice on that one deploy and reconnect; later deploys drop them once, as before. The
post-release measurements this release exists for are listed in `docs/latency.md`, "Taking the
after measurements".

### Added

- **The metrics history can see a multi-second stall.** Clients measured 0.9-3.2 s rough patches on
  2026-10-07 while every history row read event loop p99 21.3 ms, which is the sampling resolution:
  one freeze is one sample in ~3000 a minute and never reaches the 99th percentile. Each row now
  also records the event loop delay maximum, the longest garbage collection pause, host CPU steal
  ticks from `/proc/stat`, and Linux PSI stall time for CPU, memory and IO. The `/admin` dashboard
  charts them (event loop and GC, host stall time, host steal) and the Table view gains Loop max, GC
  max, Steal % and PSI columns; `/metricz` gains `eventLoopLagMaxMs` and `gcPauseMaxMs`. The new row
  keys are additive under the same schema version, so older rows read back as unmeasured, not zero.
  Steal reads 0 on the hosted box by construction (Hetzner does not report it).
- **`CONNECTION_TRACE`**, off by default: one log line per connection at close with the upgrade,
  admission, 101, pairing and close timings and the first 8 frames' arrival, size and queue-ahead,
  keyed by the `CF-Ray` header. No slot id, no IP, no content. Off installs no listener and leaves
  the forwarding path byte-identical; on, the traced listener swaps itself out after the eighth
  frame. Enabled on the hosted instance, with the relay's log rotation raised to fit it.
- **`pongOverdueDrainingTotal`** on `/metricz` (`relay_pong_overdue_draining_total` on `/metrics`),
  a Spared slow column in the `/admin` table, and a matching history counter: liveness checks a
  socket missed while it was still draining, so it was spared rather than reaped.
- **Caddy access logging, filtered.** The hosted Caddy now logs requests to a rolled file on its
  data volume with `cf_ray` and `upstream_latency_ms`, minus the slot query parameter, every
  request header and the client IP.
- **`scripts/legProbe.sh`, `scripts/burstProbe.mjs`, `scripts/slowConsumerRepro.mjs`**: the leg-by-leg
  latency probe, the idle-then-burst probe, and the slow-consumer keepalive A/B. See
  `docs/latency.md` for what they found.

### Changed

- **The keepalive no longer reaps a socket that is alive but slow, while its backlog is still in
  the relay's own queue.** A ping waits behind everything queued to the socket, so a phone draining a
  large transcript could miss a pong and be torn down mid-stream. A missed pong on a socket that made
  delivery progress since the ping now earns another interval. Progress is read from libuv's live
  write queue as well as `bufferedAmount`, because Node hands a backlog to the kernel as one batched
  write and `bufferedAmount` stayed flat for 5.4 s against a reader taking 1 MiB/s. On Linux, 24 MiB
  at 1 MiB/s: reaped mid-stream in 5 of 5 runs before, delivered in full in 5 of 5 after. Bytes that
  have already left for the kernel and the proxies downstream cannot be seen draining, so a backlog
  that fits entirely in those buffers is judged by the pong alone, as before. The contention probe
  applies the same test, so a slot-id holder can no longer get a backlogged live incumbent reaped by
  dialing in.
- **Caddy keep-alives line up with their peers.** The upstream keepalive to the relay is 4 s, below
  Node's 5 s timeout (Caddy's docs warn a longer one produces resets and 502s), and the server idle
  timeout is 16m, above Cloudflare's 900 s origin connection reuse, so Cloudflare always closes
  first. Caddy also retries a dial for up to 5 s while the relay restarts instead of answering 502:
  every one of the 23 502s it logged since July was a deploy window.
- **The relay container cannot swap.** `memswap_limit` now equals `mem_limit`; unset, Docker let it
  page another 1200m into the host's swapfile.
- **Caddy's congestion window survives idle periods.** `net.ipv4.tcp_slow_start_after_idle=0` on the
  Caddy service, so a burst after a quiet minute does not start over from the initial window.
- **Caddy runs BBR congestion control toward Cloudflare.** The edge-to-origin leg lost 0.8% of
  segments during a slow patch, and cubic shrinks its window on every loss. In a lab with this
  Caddy config, 15 ms delay and 0.8% loss, 2 MiB bursts took p90 1224 ms under cubic and 198 ms
  under BBR, with no difference on a clean path. A container namespace may only use an algorithm
  that is loaded and on the host's allowed list (stock: `reno cubic`), so `deploy.sh` loads
  `tcp_bbr`, allows it, persists both, and preflights the exact image, sysctl and Caddyfile in a
  throwaway container before it touches Caddy; `cloud-init.yaml` writes the same settings on new
  boxes.
- **Caddy is pinned to `caddy:2.8.4`** instead of the floating `caddy:2.8`, so a recreate is never
  also an unannounced upgrade.
- **The monitor's synthetic pair times the path**: both dial times and the round trip go into the
  job summary on every run, and a dial over 2 s raises a warning annotation without failing it.

### Fixed

- **A rotated Origin CA certificate is now actually loaded.** `deploy.sh` ran `caddy reload` without
  `--force`, which Caddy skips when the config is unchanged, and a rotated cert changes no config.
  Reproduced on Caddy 2.8.4: a plain reload kept serving the old serial. The reload is now forced,
  runs only when the cert, key, Caddyfile or Cloudflare range list changed, also runs on a deploy
  that otherwise skips the relay restart (where a rotation lands), and fails the run instead of being
  swallowed. `stream_close_delay 5m` softens the WebSocket cut a reload causes.
- **Caddy was reading a stale Caddyfile.** It was bind-mounted as a single file, which pins the inode
  it started with, and `git checkout` replaces the file with a new inode: the box was serving the
  2026-07-21 copy through every reload since. The config and the Cloudflare range list are now
  mounted as directories.
- **Caddy's error log recorded slot ids.** Every 502 logged the request URI, slot included. The
  error log now goes through the same filter as the access log, on the hosted instance and in
  `Caddyfile.example`.

## [0.3.4] - 2026-09-19

### Added

- **The `/admin` Table view now carries the columns an incident read actually needs.** Reading the
  2026-09-18 pairing incident from the dashboard took a fetch of `/admin/data` and a script, because
  the table showed only aggregate `Teardowns` and `Rejects` while the fields that told the story
  were JSON-only. `Teardowns` is now followed by `Peer closed` and `Pong timeouts`, and `Rejects` by
  `Park timeout`, `Slot busy`, `Probe evicted` and `Other`, where `Other` folds every remaining
  reason (including any the page has never heard of) and lists the split in its tooltip. The table
  states what the layout cannot: the two teardown columns are causes *inside* `Teardowns` with
  different units (peer closed counts pairs, pong timeouts counts sockets); a probe eviction is
  counted as both a pong timeout and a `probe_evicted` reject, so those columns overlap; and the
  rejects that end an admitted connection (park timeout, backpressure, parked overflow, the session
  caps) are counted inside `Teardowns` as well, so the two totals are not disjoint. No new counters
  and no change to the JSON shape; every row already carried these fields.
- **A UTC toggle, and the Time header names its zone.** Times rendered in the browser's own zone
  with no marker, while every desktop log line and NIC event an incident is cross-referenced against
  is UTC. A `UTC` button in the controls bar switches the table, the chart axes and the chart hover
  tooltip together, and the table's Time header reads the active zone (`Time (CDT)`, `Time (UTC)`) so
  a pasted screenshot carries it. Local remains the default and the choice is not persisted, like the
  range and the Table view toggle.

### Changed

- **The `/admin` dashboard keeps 1-minute history for 7 days instead of 48 hours.** The
  2026-09-18 router-restart incident (Kangentic/kangentic#690) was readable only because the
  dashboard was opened within two days: the diagnosis needed one-minute edges (the reap minute, the
  return minute, four short pairings in a five-minute span) that the 5-minute tier which follows
  cannot show, and resolution only ever increases, so a row folded early has lost them for good. The
  5-minute and hourly tiers are unchanged. The history file settles at roughly 25k rows rather than
  20k, still a few MB, and the `7d` range now returns a uniform week of raw rows. The row ceiling
  that backstops a forward clock step rises from 20k to 28k with it: it is enforced by dropping the
  oldest rows, so left at 20k it would have quietly trimmed the hourly tier back to about four and a
  half months, and a test now pins the ceiling above the tier arithmetic.

### Operator notes

- **The extra detail arrives over the week after the deploy, not at once.** Rows already folded
  into the 5-minute tier between two and seven days old stay that way, since aggregation is
  one-way. From the deploy on, new rows keep full detail for seven days, so the `7d` range is
  fully 1-minute after seven days of uptime. Nothing to do.

## [0.3.3] - 2026-09-13

### Added

- **The `/admin` dashboard can finally say *which* side is failing to pair.** `waitingSlots` was one
  undifferentiated number shown as "N waiting to pair", and the two cases it merged mean opposite
  things: desktops waiting says phones are not arriving, phones waiting says desktops are not
  reachable. The relay had no way to tell them apart, by construction rather than by omission, since
  both peers dial identically. Clients may now send an optional `role=desktop|mobile` alongside the
  slot, and the waiting count is split by it on the tiles, on `/metricz` as `waitingSlotsByRole`, and
  on `/metrics` as `relay_waiting_slots_by_reported_role`. The unlabelled `waitingSlots` total is
  unchanged, so nothing reading it today breaks.
- **Nothing about the existing wire contract changed, and no client change is required.** The
  parameter is optional in both directions: a client that omits it, misspells it, or sends something
  hostile is counted as `unknown` and connects exactly as before. It never rejects, so it spends no
  rate-limit budget and produces no reject reason for a prober to compare against. It is a hint and
  never a control: pairing still requires an exact match of the entire slot id, exactly the first two
  connections still pair, and a third is still rejected rather than queued. Anyone can claim any
  role, which is precisely why no decision is allowed to consult one. The desktop and mobile clients
  send it in their own time; until they do, every peer reads `unknown` and the dashboard says so.
  Two limits worth stating: the value is unverified, so the UI says "reported" rather than "is", and
  because it travels in the URL it is visible to whoever already sees the slot id, which on the
  hosted instance includes Cloudflare. A stolen history file now also reveals traffic shape by device
  class, and still nothing about who talked to whom.

### Fixed

- **The docs overstated this relay's own risk.** `README.md` and `docs/security-model.md` claimed
  that for a first-time pairing the slot id doubles as the handshake's pre-shared key, and that key
  material therefore passes through whatever terminates TLS. That stopped being true when the
  clients began deriving the slot: `@kangentic/protocol`'s `derivePairingSlotId` is a labeled hash
  of the pairing token, so the token, which is the actual Noise PSK, never leaves the QR code. The
  slot id is a routing label and a bearer credential for that rendezvous, not key material, and the
  `psk0` contribution does hold against an observer who reads the request URL. What such an observer
  gets is the pairing graph one layer earlier and the ability to deny a pairing, both of which were
  already disclosed. No code, config default, or wire behaviour changed.
- The `SLOT_ID_PATTERN` docs had the two slot lengths backwards. Current clients derive both the
  pairing slot and the ongoing-session slot as 16 bytes, so both arrive as 32 hex. The default also
  accepts 64 hex, the shape a pre-`protocol-v0.12.0` client dialed when the slot id was the pairing
  token hex-encoded; no current client produces it and the pattern has simply never been narrowed.
  The pattern itself is unchanged.
- **Every deploy that restarted the relay dropped all live sessions twice instead of once**
  (a deploy that exits at the skip gate never reaches this code). `infra/compose/docker-compose.prod.yml`
  gives Caddy `depends_on: [relay]`, so the `docker compose up -d caddy` that exists only to
  guarantee Caddy is present on a cold start pulled the relay into the same `up`. Because
  `RELAY_IMAGE_REF` has just changed by that point, compose saw the running relay as out of sync
  and recreated it, and then the explicit `--force-recreate relay` on the next line recreated it
  again. `deploy.sh` now passes `--no-deps` on that call. The comment it replaces reasoned
  correctly about never bouncing Caddy and simply did not account for the dependency edge pointing
  the other way. Found by the 2026-09-13 rollback drill, which produced three recreates where the
  script intends two (one deploy, one rollback), leaving four relay containers; one of them lived
  70 ms.

- **A rollback could restore the right image onto the wrong source tree.** The git ref to roll back
  to was read from `HEAD@{1}`, on the reasoning that it is "HEAD before the checkout the wrapper
  just did". That holds only when the checkout actually moves HEAD. Git writes no reflog entry when
  HEAD already points at the requested ref, so redeploying the ref already on the box left
  `HEAD@{1}` pointing one deploy further back. The 2026-09-13 drill restored the 0.3.2 image onto
  the 0.3.1 tree, and `rollback()` recreates the container from that tree's compose file, which is
  the file declaring the `relay_history` volume. No history was lost, because the volume
  declaration predates both refs, but the exposure was real. The ref now comes from
  `state/last_good`'s second line, written after the last successful deploy and therefore by
  definition the tree the running container was built from; `HEAD@{1}` remains the cold-start
  fallback.

- **A redeploy of unchanged code always recreated the container instead of skipping.** Same root
  cause: the stale `HEAD@{1}` was also the baseline for the skip-when-unchanged `git diff`, so a
  same-ref redeploy diffed against one deploy too far back, found changes, and dropped every live
  session. With the baseline corrected this now skips as designed.

  **Operator-visible consequence.** Re-dispatching `deploy.yml` with the currently deployed
  `image_tag` and no other change is now a genuine no-op that reports success, where it previously
  recreated the container as an accident of the stale baseline. If you were using a redeploy to
  force a relay restart, that no longer works. Changing anything in `/opt/relay/.env` still forces
  a recreate via the environment fingerprint, and `drill=healthcheck` still always recreates.
- **A deploy drew a traffic spike that never happened.** `stop()` deliberately flushes a trailing
  partial-interval row so the final seconds before a deploy are not lost, and the charts normalise
  every count as `delta / windowMs` per minute. When that last window is a fraction of a second the
  arithmetic is correct and the picture is a lie: four connections over 200 ms renders as 1,200 per
  minute, landing on the chart an operator checks immediately after deploying and flattening the real
  traffic into the baseline for the whole window. Rates are now drawn as a gap when a row covers less
  than a quarter of its intended window, with the point labelled "partial window" on hover next to
  the restart marker that already explains it. The row is still written, because losing a deploy's
  last seconds is the worse trade, and it is never clamped to a plausible-looking number, because an
  invented value is worse than an absent one. The table view showed this correctly all along, with
  raw counts beside a resolution column, and is unchanged.
- **Two connection tiles presented the same figure as though they were independent measurements.**
  On an idle relay `2 / 4,000` connections sat beside `0` live sessions and `2 waiting to pair`, and
  nothing on the page said whether that was two sockets or four. It is two: a paired tunnel is two
  sockets and a waiting peer is one, which the tiles now state outright. The relationship is only
  degenerate at rest, so no tile was removed; under real load all three numbers carry independent
  information.
- **"Pairing success" read a healthy idle relay as a failure.** A desktop with the app running is
  essentially always parked on its slot, re-dialling within a second of each 60s park timeout, so a
  relay whose only client is that desktop genuinely pairs nothing and the chart sat near zero while
  the help text said clients were "arriving and failing to pair". It is now titled "Sockets that
  paired" and says that near-zero is the resting state, pointing at the waiting split for direction.
  The figure itself is unchanged.
- **The waiting gauge could drift upward and never recover.** It was a hand-maintained counter, and a
  parked peer whose socket was already closing could be overwritten by a fresh arrival; when the old
  peer's close finally landed, the identity check saw the slot belonged to someone else and returned
  without decrementing. An idle relay accumulated phantom waiting peers that no reconnect cleared.
  The count is now derived from the slot table itself on read, so there is one source of truth and
  nothing left to drift. Found while adding the role split, which would otherwise have attributed
  each phantom to a role and made it read exactly like a real parked client.

## [0.3.2] - 2026-08-08

### Fixed

- **A phone that changed network could not re-pair for 30 to 60 seconds, and then knocked the
  desktop off too.** Roaming from wifi to cellular, entering a tunnel, or dozing leaves a half-open
  socket behind with no FIN, and a half-open socket still reads `OPEN`, so the relay had no way to
  tell the ghost from a live peer. It rejected the returning phone as `slot_busy` on every retry
  until the ping/pong loop noticed, which takes one to two full `PING_INTERVAL_MS` cycles because a
  socket that dies just after a tick survives that tick. When the reap finally landed it tore down
  the healthy desktop as well, so both ends paid a fresh TCP, TLS, WebSocket upgrade and Noise
  handshake. Now a newcomer arriving on an already-paired slot pings both incumbents and reaps
  whichever fails to answer within the new `CONTENTION_PROBE_TIMEOUT_MS` (2s). The relay only
  learned to ask a question it could already answer at the one moment the answer mattered.
- Nothing about the wire contract changed, and no client change is required. The newcomer still
  gets the same `4409` with the same reason string, the survivor still gets `4000`, and the
  sequence of events is the one that already happened, just seconds after the roam instead of a
  minute. Eviction is earned by failing a liveness probe and never by arriving later, so arriving
  second buys a client nothing. Note that a 2s probe is a liveness check rather than proof of death:
  an incumbent draining a large outbound backlog can miss it while alive, so raise
  `CONTENTION_PROBE_TIMEOUT_MS` or set it to `0` where that trade does not suit. Reaped incumbents
  are counted as
  `probe_evicted` in `rejectsByReason` alongside the existing `heartbeat` teardown cause, so an
  operator can tell contention-triggered reaps from routine ones.

## [0.3.1] - 2026-08-07

### Added

- **The `/admin` header names the signed-in Cloudflare Access account**, with a sign-out action that
  links to Cloudflare's own `/cdn-cgi/access/logout`. A private operational surface that opens
  instantly, with no sign of a gate, reads as one that has no gate. Nothing here authenticates
  anything: `Cf-Access-Authenticated-User-Email` stays display-only, never reaches an authorization
  decision, is length-bounded before it is echoed, and is written with `textContent` so a forged
  header carrying markup is inert by construction. The relay grows no session, so it has nothing of
  its own to sign out of. Absent the header, as over an SSH tunnel, the page shows no identity at
  all rather than a blank one.

### Fixed

- **0.3.0 shipped the `/admin` dashboard that production could not enable.** `deploy.yml` generates
  `/opt/relay/.env` and overwrites it wholesale on every deploy, and its template never gained
  `ADMIN_ENABLED` or `METRICS_HISTORY_PATH`. Editing the file on the box appeared to work and was
  reverted by the next deploy. Both variables now live in the workflow, which is the only place
  production configuration can survive.
- **A deploy whose only change was configuration silently did nothing and reported success.**
  `deploy.sh` skipped the container recreate whenever a `git diff` over the image's build inputs
  came back empty, and neither the environment file nor the compose directory was among them. The
  environment cannot be covered by a `git diff` at all, since it is delivered out of band and is
  deliberately not in git, so it is fingerprinted by `sha256` in the state directory instead;
  `infra/compose` joined the diff list, because mounts, `mem_limit` and ports change the running
  container without changing the image. The fingerprint is recorded only after a successful deploy,
  so a rollback leaves the previous value and the next attempt recreates rather than skipping. Both
  fixes took effect immediately rather than at this release, since deploy logic runs from the
  checked-out ref rather than from the image.
- **A rate axis whose every tick read `0/s`.** Small rates were rounded to one decimal place, so a
  quiet relay drew five identical `0/s` labels beneath a curve with an obvious peak: the shape said
  something happened and every label said nothing did. Values below 1 now keep two significant
  figures.
- **A chart that rendered nothing while its axis was scaled to real data.** A run of exactly one
  non-null sample emits a bare SVG `moveto`, and a path that only moves paints nothing. "Average
  frame size" is almost entirely such runs on a quiet relay, being null in every interval that
  forwarded no frames, so it came out blank rather than sparse. Isolated points now draw a dot.

## [0.3.0] - 2026-08-07

### Added

- **A private `/admin` dashboard, with history that outlives the process.** `/metrics` and
  `/metricz` are snapshots of counters that zero on every restart, so the relay could answer "is
  it up right now" and nothing else. The relay now samples its own aggregate counters on a timer
  into an append-only NDJSON store, and serves a page built to answer five operational questions:
  how many users are connected, when a bigger box is needed, whether the relay itself is healthy,
  how it is performing for users, and what problems clients are hitting. Retention is tiered
  automatically (1-minute rows for 48 hours, 5-minute for 30 days, hourly for a year), settling at
  roughly 20k rows and a few MB.
- **Three new variables, all defaulting off:** `ADMIN_ENABLED`, `METRICS_HISTORY_PATH`, and
  `METRICS_HISTORY_INTERVAL_MS` (default `60000`). Off is structural rather than a runtime flag
  check: with them unset there is no timer, no file handle, no route, and no event-loop-delay
  monitor. **The public image and every self-hoster are unaffected until they opt in.**
- **`/metricz` gains process health**: `cpuPercent`, `cpuPercentWindowMs`, `eventLoopLagP99Ms`,
  and `rssPercent`, plus `historyRecorderHealthy` and `historyPersistence` when a recorder is
  running. Purely additive, and it keeps its token gate: it stays the machine surface CI consumes,
  where `/admin` is the human surface gated at the edge. Nothing was removed or renamed, so
  `monitor.yml` and `scripts/loadTest.mjs` need no change.
- **`/preview`**, a local rig that seeds ~11k rows across 40 days and runs the dashboard against
  them, since the only way to review a visual surface is to look at it.

### Changed

- **The teardown-cause grouping now has exactly one definition.** `buildClosedByCause` in
  `src/http/metrics.ts` is fed lifetime totals by `/metricz` and per-interval deltas by the
  history rows, so adding a cause cannot leave one surface behind. The output shape of
  `/metricz`'s `closedByCause` is unchanged.

### Operator notes

- **The relay does not authenticate `/admin`, deliberately.** It stays a relay that authenticates
  nothing, so the gate belongs upstream: Cloudflare Access scoped to the **`/admin*` path**, not
  the bare hostname. Scoping an Access app to the whole host would break every relay client, since
  the WebSocket endpoint shares that hostname. Create the Access application **before** setting
  `ADMIN_ENABLED=true`. The relay logs a warning at startup whenever the surface is on, and
  `Cf-Access-Authenticated-User-Email` is display-only, never an authorization input.
- **`METRICS_HISTORY_PATH` must be absolute and on a mounted volume**, and is rejected at startup
  otherwise. A relative path resolves against the container's working directory and would write
  history into the ephemeral image layer that the very next deploy discards, which is the exact
  failure the store exists to prevent. The production compose file declares a named
  `relay_history` volume for this; a named volume rather than a bind mount, because the image runs
  as `node` and a bind mount arrives root-owned, failing in production only.
- Doing nothing is a supported outcome. This release changes no default and requires no action to
  keep the relay behaving exactly as it did in 0.2.2.

## [0.2.2] - 2026-08-07

### Added

- **`/healthz` now reports the running build's `version`**, read from `package.json` at import so
  it cannot drift from the deployed image. The body gains a key but keeps `"status":"ok"` intact
  as a contiguous substring, so the deploy health gate and any *contains*-matching uptime monitor
  keep working; a monitor comparing the whole body for equality has to be switched to a contains
  check. The field is omitted entirely, never faked, if the manifest cannot be read. The desktop
  app's "Test connection" pill picks this up with no desktop release needed.
- **First-time pairing now has relay-level proof.** The integration test covered only the KK
  reconnect handshake; it now also drives a real IKpsk0 pairing handshake through a live relay,
  including the pre-pair buffer-and-flush path that carries pairing message one.

## [0.2.1] - 2026-08-05

### Fixed

- **A tagged release could not deploy.** `release.yml` passed the git tag verbatim (`v0.2.0`) as
  the image tag to pull, but `docker/metadata-action`'s `{{version}}` publishes it without the
  leading `v` (`0.2.0`), so the box tried to pull a tag that was never pushed and the deploy died
  on `failed to resolve reference`. The bug was latent from the start of the pipeline: 0.1.0
  changed nothing build-relevant, so `deploy.sh` short-circuited on "no build-relevant changes"
  and never reached the pull. 0.2.0 bumped `package.json`, which is build-relevant, and surfaced
  it. Production was never touched - the pull fails before any container is recreated - so 0.2.0
  is a published release that never shipped, and this is the first version to deploy through the
  tag path.
- The image job now asserts the tag it hands to the deploy is one it actually published, so a
  future drift between the deploy tag and `metadata-action`'s naming fails in the build, before
  the production box is contacted.

## [0.2.0] - 2026-08-05

The relay itself is unchanged from 0.1.0 - this release carries no `src/`, `Dockerfile`, or
dependency change, so the image content is identical. It exists because how the relay reaches
production changed, which matters to anyone running this pipeline or reading the deployment docs.

### Changed

- **Merging to `main` no longer deploys.** A merge publishes an image (`latest`,
  `sha-<full sha>`) and stops; only a `vX.Y.Z` tag reaches the hosted instance. Landing a change
  and shipping it are now separate decisions, `main` can carry merged-but-unreleased work, and
  production always runs a version with a changelog entry. The board models this with a Release
  column (`/release`) after Merge. `release.yml`'s deploy job is gated on tags and now needs
  `gh-release`, which makes the changelog a hard pre-deploy gate: a version with no `CHANGELOG.md`
  section fails the release and therefore never ships. Deploys that are not releases (rollback,
  redeploy, the rollback drill) continue to run `deploy.yml` via `workflow_dispatch` with an
  explicit `image_tag`.

## [0.1.0] - 2026-08-05

First tagged release. The relay has been running from `main` builds; this promotes that work to a
versioned, immutable image (`ghcr.io/kangentic/relay:0.1.0`) with a published changelog.

### Added

- `docs/security-model.md`: what pairing and routing integrity the relay guarantees and how each
  claim is tested, why slot ids cannot be guessed (entropy, not rate limiting), what an attacker
  holding a slot id can and cannot do, the IP-trust rules, logging and metrics exposure, and the
  risks the design accepts. Written after a pre-production audit of the rendezvous path, which
  found no way for a third party without the slot id to reach, join, or observe a pairing.
- `MAX_UNPAIRED_CONNECTIONS` (default: half of `MAX_CONNECTIONS`, minimum 2): a ceiling on
  connections that have not yet found a partner, so a flood of parked sockets cannot consume the
  global cap and starve pairings that would otherwise succeed. A connection releases its place the
  moment it pairs, not when it closes. Rejections answer the same HTTP 503 as the global cap but
  count under a distinct `unpaired_cap` reject reason.
- `METRICS_ALLOW_UNAUTHENTICATED` (default `false`): opt-in to serving `/metrics` and `/metricz`
  without a token on a genuinely private deployment. See the Changed entry below for why the
  default flipped.
- GHCR publish and deploy pipeline: `.github/workflows/release.yml` builds and pushes
  `ghcr.io/kangentic/relay` on every merge to `main` (tagged `latest` and `sha-<full sha>`) and on
  `vX.Y.Z` tags (semver tags plus a GitHub release with changelog), then deploys automatically
  through a protected `production` environment. `.github/workflows/deploy.yml` resolves the target
  box by Hetzner label, runs `scripts/deploy/deploy.sh` on the box over a restricted SSH key, gates
  on a three-condition health check (container identity, image digest, health status), and rolls
  back to the previous image digest automatically on failure. `.github/workflows/monitor.yml` and
  `cloudflare-ranges.yml` add scheduled `/metricz` and synthetic-pairing checks and a weekly
  Cloudflare IP range refresh.
- `infra/`: committed, parameterized Hetzner provisioning (`hetzner/cloud-init.yaml`,
  `hetzner/provision.sh`), the production Caddy + Cloudflare Origin CA TLS setup
  (`compose/docker-compose.prod.yml`, `compose/Caddyfile.prod`), and the deploy runbook
  (`infra/README.md`), so self-hosters follow the identical path to Kangentic's own hosted instance.
- `docker-compose.dev.yml`: opt-in overlay to build the relay from source instead of pulling the
  published image.
- `scripts/deploy/synthetic-pair.mjs`: a two-peer WebSocket round-trip probe used by the monitoring
  workflow, the only check that proves pairing actually works end to end.
- `scripts/loadTest.mjs`: `--metrics-token` flag (also read from `RELAY_METRICS_TOKEN`) so the load
  test can read `/metricz` from an instance with `METRICS_TOKEN` set.
- `/metricz`: a JSON metrics endpoint mirroring `/metrics` (same enable/token gating) with
  process RSS, uptime, and connections-closed-by-cause counters. Causes count in different
  units: peer-closed, backpressure, and the session caps count pair teardowns (two sockets
  each); parked-overflow, heartbeat, and park-timeout count single sockets. Still
  aggregate-only: no slot ids, IPs, or content.
- `relay_peer_closed_total` Prometheus counter for paired tunnels torn down by one half closing.
- README "Performance and vertical scaling" section with measured numbers and the
  slot-affinity horizontal-scaling path.
- Initial relay implementation: slot-based WebSocket rendezvous, runaway-bill guards (slot-id
  format validation, per-IP and per-slot rate limits, connection caps, per-session and per-message
  byte caps, backpressure teardown), WS-level ping/pong keepalive with pong-timeout reaping, a
  pluggable admission seam (in-process policy and an out-of-process webhook), `/healthz`, `/readyz`,
  and `/metrics` operational endpoints, structured logging with slot-id hashing, graceful SIGTERM
  shutdown, Docker and docker-compose deploy tooling, and CI (lint, typecheck, unit tests,
  `@kangentic/protocol` integration test, Docker build smoke check).

### Changed

- **`/metrics` and `/metricz` now require a token.** With `METRICS_TOKEN` unset they answer 404
  (not 401, which would advertise that a gated surface exists) unless
  `METRICS_ALLOW_UNAUTHENTICATED=true`. Neither surface has ever carried slot ids or IPs, but the
  live waiting/paired gauges reveal when pairings form and the per-reason reject counters tell a
  prober exactly which guard they tripped, which is a feedback channel worth denying a stranger.
  The gate is an explicit flag rather than something inferred from `BIND_ADDRESS`, because a
  containerised relay binds `0.0.0.0` whether the host publishes the port to loopback or to the
  world. The bearer token is now compared in constant time. **Breaking for self-hosters who read
  metrics:** set `METRICS_TOKEN`, or `METRICS_ALLOW_UNAUTHENTICATED=true`.
- An admission webhook returning 4xx is now an explicit deny, honored even under
  `ADMISSION_FAIL_OPEN`. It previously shared a catch with network errors, so a control plane that
  denied the natural REST way (403 with `{"allow": false}`) admitted the connection instead. A
  5xx, timeout, or network error still counts as the control plane being unavailable and follows
  `ADMISSION_FAIL_OPEN`. A deny `reason` is forwarded as the WebSocket close reason and so is
  capped at 123 UTF-8 bytes (the close frame's limit), degrading to the generic `denied` beyond
  that rather than throwing mid-teardown.
- `docker-compose.yml` now pulls `ghcr.io/kangentic/relay` instead of building from source (the
  `build: .` key previously present made `docker compose up -d` silently ignore the published
  image). Port 8080 is now bound to `127.0.0.1` only, `ulimits.nofile` is raised to 65535 matching
  the README's fd-headroom guidance, and `stop_grace_period` is set to 20s, leaving margin beyond
  `SHUTDOWN_GRACE_MS`'s 10s default so the process drains on its own rather than being SIGKILLed
  mid-drain.
- README: updated the self-hosting deploy guidance from a Hetzner CX23 baseline to a CPX11, and
  fixed the deploy steps to require `TRUSTED_PROXY_CIDRS` alongside `TRUST_PROXY=true` - setting
  `TRUST_PROXY=true` alone previously trusted `CF-Connecting-IP` / `X-Forwarded-For` from any peer,
  which let a client forge either header and bypass every per-IP cap and rate limit (now enforced in
  code, see the next entry).
- `TRUST_PROXY=true` with an empty `TRUSTED_PROXY_CIDRS` now fails closed at startup: `loadConfig`
  throws a `ConfigError` instead of booting, and every configured CIDR is validated at load time so
  a malformed entry (including a trailing-slash typo like `10.0.0.0/`, which would otherwise behave
  as a match-everything `/0`) cannot reach the trusted-proxy matcher at request time. The relay's
  own `X-Forwarded-For` parsing also now walks from the rightmost untrusted hop rather than the
  leftmost, so a proxy that appends to the header instead of replacing it does not open a spoofing
  path. **Breaking for self-hosters:** a `TRUST_PROXY=true` deployment with an empty
  `TRUSTED_PROXY_CIDRS` that previously booted (and trusted every peer) will now refuse to start;
  set `TRUSTED_PROXY_CIDRS` to the fronting proxy's address or subnet.
- Default `SLOT_ID_PATTERN` now accepts the 32-hex ongoing-session slot
  (`^([0-9a-f]{32}|[0-9a-f]{64})$`) in addition to the 64-hex pairing slot. The old default
  (`^[0-9a-f]{64}$`) let pairing succeed but rejected every session rendezvous at upgrade time,
  because `@kangentic/protocol`'s `deriveSessionSlotId` produces a 16-byte (32-hex) slot.
  Deployments that pinned `SLOT_ID_PATTERN` explicitly should widen it the same way.
- permessage-deflate is now explicitly disabled on the WebSocket server rather than left to the
  `ws` default: ciphertext is incompressible, and the extension would cost CPU and per-connection
  zlib memory for nothing.
- The per-frame forwarding hot path no longer does a slot-table lookup for session-byte
  accounting (pair state is cached on the connection) and no longer allocates a send-options
  object per frame.

### Fixed

Found by a pre-production audit of the rendezvous path. None of these let a third party pair into
another peer's slot; they are rate-limit evasion, availability, and accounting defects.

- `CF-Connecting-IP` was trusted without being parsed, unlike the `X-Forwarded-For` path. Behind a
  proxy that forwards the header rather than overwriting it, a client could send an arbitrary
  string and get a fresh full-burst rate-limit bucket on every request, bypassing
  `RATE_LIMIT_IP_PER_MIN` and `MAX_CONNECTIONS_PER_IP` entirely and growing the limiter's key map
  without bound. Kangentic's own deployment was unaffected (Caddy overwrites both headers); a
  self-hoster behind a generic nginx or Caddy was not.
- An upgrade that `ws` refused outright (missing or malformed `Sec-WebSocket-Key`, bad version,
  non-GET, or a socket that died while the admission decision was awaited) never invoked the
  completion callback, so the global and per-IP cap reservations taken beforehand were never
  returned. Malformed upgrades could walk the relay to refusing every pairing.
- The pre-pair flush forwarded a parked peer's buffered frames without charging them against
  `MAX_SESSION_BYTES` or checking `MAX_BUFFERED_BYTES`, letting up to `MAX_PARKED_BUFFER_BYTES`
  per session pass outside both caps.
- A connection rejected for a busy slot released a per-slot cap reservation it never held, walking
  `MAX_CONNECTIONS_PER_SLOT` toward zero while both real peers were still connected.
- `IPV6_PREFIX_BITS` truncated whole 16-bit groups without masking the final partial one, so any
  value not a multiple of 16 silently aggregated less than asked (a `/56` behaved as a `/64`).
- README, `docs/architecture.md`, and `infra/README.md` described slot-id log hashing as the
  pairing-graph mitigation. No log line contains a slot id at all, hashed or raw, which is stronger
  than documented but was unenforced; a test now fails the build if a logger call site is ever
  given one. `LOG_SLOT_HASHING` and `SLOT_LOG_SALT` are documented as the inert-but-sanctioned path
  for any future slot logging.
- `ADMISSION_WEBHOOK_URL` was documented as functional, but the shipped binary never constructs the
  webhook policy: it is a library seam for an embedder calling
  `createRelay(config, { admissionPolicy })`. Documented as such so no operator sets the variable
  and believes access is gated.
- Close codes 4400, 4410, and 4503 were documented but never sent (a bad slot is rejected
  pre-upgrade with HTTP 400, draining uses the standard 1001, and an unanswered ping is reaped with
  `terminate()`, yielding 1006). They are now marked reserved so a client is not written to wait
  for one.
- "Honest metadata disclosure" now records that the slot id travels in the request URL and that
  Cloudflare terminates TLS on the hosted instance, and that the reconnect slot id is stable for
  the life of a pairing.
