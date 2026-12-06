# @kangentic/relay

A tiny, stateless, blind WebSocket rendezvous relay for the Kangentic mobile companion. It
forwards only opaque ciphertext frames between two peers that both dial out to it. It
authenticates nothing and reads nothing. Full context: [README.md](README.md).

This is a **sibling repo** to [`kangentic`](https://github.com/Kangentic/kangentic) (the
desktop app, which is the relay's client) and to `@kangentic/protocol` (the end-to-end crypto
layer this relay forwards but never imports at runtime). It is registered as its own Kangentic
project with its own board, worktrees, and skills - not a subdirectory of the desktop repo.

## Tech Stack

- **Language:** TypeScript, strict mode, ESM (`"type": "module"`)
- **Runtime dependencies:** `ws`, and `@sentry/node` for crash reporting (production). The SDK
  was added deliberately on 2026-11-21, by the owner's decision, over a hand-rolled envelope POST:
  for supportability, and so the reporting path tracks upstream fixes rather than depending on a
  hand-written stack parser for grouping quality. It is loaded only when `SENTRY_DSN` is set (see
  "Crash reporting" under Architecture). Any further runtime dependency is a decision to escalate,
  not a convenience.
- **Dev dependency:** `@kangentic/protocol` (used ONLY by the integration test, never at
  runtime by `src/**` - see "The blindness guarantee" below). It is pinned to a published
  `^x.y.z`; because the relay is blind, it almost never needs to track protocol changes (only
  when the handshake or framing the integration test exercises changes). On the rare occasion it
  does, follow the shared strategy the consumers use: `main` of the kangentic monorepo is the
  protocol's source of truth, iterate by building and linking the sibling `packages/protocol`
  into `node_modules` for local dev, and publish to npm only at a release milestone (the full
  workflow lives in kangentic-mobile's `docs/developer-guide.md` and the desktop's
  `docs/mobile-bridge.md`).
- **Build:** `tsc` (no bundler)
- **Tests:** Vitest, two workspace projects (`unit`, `integration`)
- **Deploy:** Docker (multi-stage, non-root runtime), docker-compose, GitHub Actions CI
- **Analytics (`analytics/`, not the relay):** the stock Umami image, Postgres 17 and cloudflared,
  run on the relay's box as their own compose project with their own workflow
  (`.github/workflows/analytics.yml`), CI key and runbook (`analytics/README.md`). It adds no npm
  dependency and nothing the relay's image or `src/**` sees. Its tests are `node:test` files under
  `analytics/test/`, outside Vitest's `test/**` include, run by its own workflow.
- **Node:** pinned 22 (`.node-version`, `.nvmrc`); `engines.node ^20.19.0 || ^22.13.0`, made a
  hard install failure by `.npmrc`'s `engine-strict=true` (see "Node 22 is required" under
  Testing). The range is derived, not chosen: it is the intersection of every installed package's
  own range, and `test/engines.test.ts` fails when a dependency bump narrows it further

## Project Structure

```
src/
  index.ts            # entry: calls main() and turns a startup failure into exit 1
  main.ts             # startup order: config, crash reporting, relay, SIGTERM/SIGINT, listen
  crashReporting.ts   # DSN-gated Sentry: dynamic import, pinned options, allowlist scrub, per-site cap
  config.ts           # env-var parsing into a frozen Config; fails fast on bad values
  types.ts            # Conn, SlotState, Config, decision types
  closeCodes.ts        # app-level WS close codes (4000-4999) + RejectReason and TeardownCause unions
  server.ts           # createRelay(): http.Server + WebSocketServer(noServer); upgrade+connection wiring
  rendezvous.ts       # SlotTable: park/pair/reject/teardown - the core routing logic
  connection.ts       # Conn factory, per-message forwarding hot path
  connectionTrace.ts  # opt-in CONNECTION_TRACE: per-connection dial + first-frame timings, keyed by CF-Ray
  dialCorrelation.ts  # `dial` id lines ('dial rejected' / 'dial closed'), their ceiling, teardown cause
  keepalive.ts        # WS ping/pong liveness + reaping; spares a socket still draining (readOutboundQueue)
  admission.ts        # AdmissionPolicy interface, allowAllPolicy, webhook policy
  guards/             # slot-id format, rate limiting, connection caps, role and dial id parsing
  net/clientIp.ts     # real client IP behind a trusted proxy, IPv6 bucketing
  http/               # /healthz (+ build version), /readyz, /metrics (Prometheus), /metricz (JSON + RSS),
                      #   /admin dashboard + /admin/data (adminPage.ts holds the inline page)
  history/            # metrics history recorder: rows.ts (schema + delta/aggregation math),
                      #   recorder.ts (timer, ring, NDJSON store, compaction), processSampler.ts
  version.ts          # own package.json version, resolved once at import; undefined if unreadable
  logging.ts          # structured JSON logs; slot ids hashed by default
test/
  helpers/            # relayHarness.ts (real relay on an ephemeral port), wsClient.ts
  integration.protocol-handshake.test.ts   # real @kangentic/protocol handshake through the relay
  blindness.test.ts   # asserts src/** never imports @kangentic/protocol at runtime
  fixtures/           # child processes for crashReporting.process.test.ts (crash, scrub-over-the-wire)
  engines.test.ts     # engines.node stays inside every installed package's own Node range
  *.test.ts           # one file per module, matching src/ 1:1
scripts/
  loadTest.mjs        # load-test harness: N slot pairs x M frames x S bytes against a dedicated instance
  flakeHunt.mjs       # runs the unit suite N times; reports the worker-crash rate and the file that crashed
  roamRepro.mjs       # A/B measurement of re-pair time after a roam, contention probe off vs on
  slowConsumerRepro.mjs  # A/B: does the keepalive reap a live reader draining a deep backlog (run on Linux)
  legProbe.sh         # 1 Hz per-leg latency probe (client: edge vs origin; box: Caddy, relay, TCP counters)
  burstProbe.mjs      # time a burst after an idle period through a relay URL (slow-start before/after)
  originLegStalls.mjs # edge-to-relay time of every traced dial, dated by CF-Ray; stall episodes by day/colo
  review-verdict.mjs  # /code-review's Ready-or-Blocked verdict + commit ledger, computed from findings.json
  lib/is-entrypoint.mjs  # realpath-based "was this module the entry script", so a test can import one
analytics/            # Umami on the relay box, fenced; its own compose project, workflow and runbook
  compose.yml         # name: analytics; db, umami, tunnel, one-shot jobs; hard caps, no swap, no ports
  umami/en-GB.json    # label file ("app" for "website", "Users" for "Visitors"), generated
  deploy/             # the analytics CI key's forced-command wrapper, and the on-box deploy.sh
  systemd/            # nightly backup and monthly 13-month id swap timers
  scripts/            # backup, restore, rekey, delete-install (bash); setup, replay, rename (node)
  sql/                # read-only role, id swap, delete one install, their identity guard
  test/               # node:test: compose invariants, board definitions, and jobs against a throwaway stack
```

**Nothing under `analytics/` may reach the relay's deploy path.** A change to `.dockerignore`,
`package*.json`, `tsconfig*`, `src/` or `infra/compose/` recreates the relay on its next release,
and the relay's `deploy.sh` must never learn the `analytics` project name. Keep the two stacks
independent in both directions; `analytics/README.md`, "Next to the relay", lists what holds that.

## Commands

- `npm install` - install dependencies (worktrees do not share `node_modules` with the main
  checkout; always run this first in a fresh worktree)
- `npm run dev` - run locally with `tsx watch`
- `npm run build` - compile to `dist/`
- `npm run typecheck` - `tsc --noEmit`
- `npm run lint` - ESLint (`--max-warnings` not set but CI treats any error as a failure)
- `npm test` - unit tier only
- `npm run test:integration` - the real-handshake integration test
- `npm run test:flake` - run the unit suite repeatedly to measure an intermittent worker crash
  (`-- --runs 30`); see [docs/testing.md](docs/testing.md)
- `npm run test:roam` - measure re-pair time after a roam with the contention probe off vs on
  (needs `npm run build` first); see [docs/testing.md](docs/testing.md)
- `docker compose up -d` - self-host locally

## Architecture

### The wire contract (fixed, defined by the desktop client, not this repo)

A client dials `${relayUrl}?slot=<32-or-64-char-hex>` with no subprotocol, no headers, no hello
frame. The relay pairs exactly two connections presenting the same slot and forwards binary
messages between them byte-for-byte. See `README.md`'s "The blind-relay guarantee" section.

Two optional parameters ride alongside, and both are unauthenticated, never reach a pairing,
routing, cap, or rate-limit decision, and **cannot reject**, so every client that predates them
keeps working unchanged. Because the contract is defined by the desktop client rather than here,
the relay ships each ahead of the clients and reads nothing from anyone until they send it.

- `&role=desktop|mobile`, parsed by `src/guards/peerRole.ts`: a self-declared hint that attributes
  the waiting-slots gauge and nothing else. Absent, misspelled, or hostile all collapse to
  `unknown`. Validate at the edge and never let the raw string reach a metric label, or a stranger
  can mint unbounded Prometheus series.
- `&dial=<16 lowercase hex>`, parsed by `src/guards/dialId.ts`: a per-dial-attempt id the client
  mints from a CSPRNG, never per install or session, and records in its own error reports. It is
  the join key for the relay's one log line per dial (`src/dialCorrelation.ts`). Anything but the
  exact shape collapses to `null`, and so does an id found inside the slot. Unlike `role`, the
  validated value is logged, because that is its job, but it **never reaches a metric**: it is
  unbounded by nature, and no closed enum exists to collapse it to.

### The blindness guarantee (load-bearing, self-maintaining)

`src/**` must never import `@kangentic/protocol` at runtime, and no code path may parse,
decode, or branch on frame content. `@kangentic/protocol` appears only as a devDependency,
imported by exactly one file: `test/integration.protocol-handshake.test.ts`, which proves a
real Noise handshake and secretstream-sealed message round-trips through a live relay
instance while the relay itself never touches any of it. (That file covers both patterns the
product performs: KK, the *reconnect* handshake, over the paired forwarding path, and IKpsk0,
the *first-pairing* handshake, sent while the initiator is still parked alone so it travels
the pre-pair buffer-and-flush path instead. The relay is blind to both, so the distinction
matters for docs and tests, not for `src/**`.) `test/blindness.test.ts` mechanically
enforces the import restriction, and `/code-review` re-runs it as a pre-flight Critical-severity
gate on every review. Treat any change that would need to import the protocol package into
`src/**` as a design smell to escalate, not a quick fix.

### The /admin dashboard and metrics history

`ADMIN_ENABLED` serves a private dashboard; `METRICS_HISTORY_PATH` points at an append-only
NDJSON store the relay samples on a timer. Both default off, and off is **structural**, not a
runtime flag check: `createHistoryRecorder` is simply never called, so no timer, no file handle,
no route, and no event-loop-delay monitor exist. Four invariants are load-bearing:

- **The forwarding hot path stays untouched.** `Metrics.onForward()` is two integer increments.
  Nothing in this feature runs per frame. A change that needs per-frame work here is a redesign,
  not a tweak.
- **Counters are stored as per-interval deltas, never raw totals**, since they zero on restart
  and raw values would draw every deploy as a giant negative spike. The delta baseline is taken
  at recorder *construction*, not on the first tick, because `createRelay` accepts an injected
  `Metrics` that may already be warm.
- **Compaction buckets on epoch-aligned boundaries**, which is what makes it idempotent, and
  resolution may only ever increase. Bucketing relative to `now` would drift and double count.
- **The relay does not authenticate `/admin`.** That is deliberate (it stays a relay that
  authenticates nothing); the gate is Cloudflare Access scoped to `/admin*`. Do not add an
  in-process login. See `docs/security-model.md`.

`/metricz` is not superseded by this: it is the machine surface `monitor.yml` and
`scripts/loadTest.mjs` consume, and it keeps its token gate. The two surfaces share a data
definition rather than an auth mechanism: `buildClosedByCause` in `src/http/metrics.ts` is the
single place the teardown-cause grouping is defined, fed lifetime totals by `/metricz` and
per-interval deltas by the history rows.

New history row keys are **additive under the same schema version**, never a bump: a bump turns
every older row into an unknown version that is kept but never served, hiding the very baseline the
new fields are compared to. A nullable field that is measured is written even at zero, since
absence is how a reader tells "not measured" from "measured nothing" (see `cp` and the stall keys in
`rows.ts`).

### Connection trace and keepalive liveness

`CONNECTION_TRACE` (`src/connectionTrace.ts`) is the one opt-in exception to "nothing runs per
frame", and it is bounded on both sides: off is structural (no accept listener, no trace object, the
plain `message` listener), and on, a separate listener records only the first `TRACE_FRAME_LIMIT`
frames and then swaps itself for the plain one. Keep it that way; a trace that grows a branch in
`onMessage` or records every frame is a redesign. Its log line is built from an allowlist and never
carries a slot id or an IP.

The **dial correlation lines** (`src/dialCorrelation.ts`) are the permanent per-connection log
record, and they deliberately do not hang on `CONNECTION_TRACE`, which is an investigation flag
meant to be switched off. They are gated on the client sending a valid `dial` id instead, so a
prober that sends none writes nothing, and capped process-wide by `DIAL_LOG_MAX_PER_MIN`. Nothing
in them runs per frame: one clock read at the dial parse, one stamp at the 101, and one line at the
reject or the close. `Conn.teardownCause` is recorded where each relay-initiated teardown starts,
first writer wins, because a 'close' event's code alone cannot tell a keepalive reap from a client
that vanished. A new teardown site must record its cause. `test/logging.test.ts` pins the exact
fields of all three per-connection lines.

The keepalive spares a missed pong when the socket made delivery progress
(`isDraining(readOutboundQueue(...))`). `readOutboundQueue` reads libuv's `writeQueueSize` off the
socket's internal handle, which is not public API; `test/keepalive.test.ts` reads it off a real
socket so a Node or ws upgrade that moves it fails the build. Do not drop that test or "simplify"
the check to `bufferedAmount` alone: measured on Linux, `bufferedAmount` stays flat under Node's
batched `writev` and the check then spares nothing (`docs/latency.md`).

### Crash reporting (DSN-gated, structurally off)

`SENTRY_DSN` reports process crashes and a closed list of operator-actionable errors to Sentry
(`src/crashReporting.ts`). Every invariant here was measured against `@sentry/node` 11.16.0, and
each has a test that fails when it breaks:

- **Off is structural.** No DSN, no `import('@sentry/node')`: no handler, no client, no
  connection. Only `src/crashReporting.ts` may name the SDK, as `import type` plus the one dynamic
  import below the DSN check (`test/crashReporting.test.ts`, `crashReporting.offByDefault.test.ts`).
- **The relay dies the same way with or without it.** Docker's restart and the monitor's uptime
  check depend on a crashed process exiting. Only `onUncaughtExceptionIntegration`, at its default
  options (which flush for at most `shutdownTimeout`, 2 s, then exit 1). **Never add
  `onUnhandledRejectionIntegration`**: in its default `warn` mode a relay with a DSN survived an
  unhandled rejection, and in `strict` mode it still swallowed an `AbortError`. Without it, Node's
  own `throw` mode routes every rejection into the uncaught handler. **Nothing in `src/` may
  register a process-level `uncaughtException` / `unhandledRejection` listener**: the SDK's
  `exitEvenIfOtherHandlersAreRegistered` defaults to false, so it exits only while it is the sole
  listener. `test/crashReporting.process.test.ts` compares real deaths in child processes.
- **The SDK runs with almost nothing on.** `defaultIntegrations: false` (the defaults instrument
  HTTP, which would read `?slot=` and the client IP off the upgrade path),
  `enableRuntimeChannelInjection: false` (else the client installs a module loader hook that
  rewrites dependency source), and `dataCollection` with every category off (SDK 11 removed
  `sendDefaultPii`). No `--import` instrument hook in the Dockerfile or start script.
- **`beforeSend` builds a new event from an allowlist**, never a filtered copy, and masks
  slot-shaped hex and IPs in the message. The process test checks every byte the ingest receives.
- **Capture sites are a closed list, each capped at once an hour.** Never capture anything a
  client can trigger per connection (socket errors stay at `debug`, webhook failures at `warn`).

### Open-core admission seam

`src/admission.ts`'s `AdmissionPolicy` is the only extension point a future, separate, private
control-plane repo needs to gate access to Kangentic's *hosted* instance. Because this relay is
AGPL-3.0-only, that control plane must attach **out of process** (the `ADMISSION_WEBHOOK_URL`
seam), never by importing this package in-process - see README's "Open-core and licensing"
section for why.

### Runaway-bill guards

Every guard (slot-id format, per-IP/per-slot rate limits, connection caps, byte caps,
backpressure teardown) is environment-configurable with a sane default. See `src/guards/*`,
the README config table, and `.env.example`. Keep all three in sync - see
`.claude/rules/docs-stay-in-sync.md`.

### Testing

Two tiers, no UI/E2E (this is a headless server, not an app):
- **Unit** (`test/*.test.ts`, Vitest): fast, spins up a real relay on `port: 0` where useful.
- **Integration** (`test/integration.protocol-handshake.test.ts`): the one place
  `@kangentic/protocol` is imported, proving end-to-end blind forwarding with real crypto.

`/test` runs both; `/pull-request` offloads both to CI and only runs `typecheck` + `lint`
locally.

**Node 22 is required, and it is load-bearing for the local gate.** On Node 24 the Vitest worker
dies on roughly 1 run in 10 (native fail-fast, exit `0xC0000409`, no stderr), taking one test
file's results with it, so `npm test` goes red with nothing having failed. Measured: 5 crashes in
48 Node 24 runs, 0 in 40 Node 22 runs on the identical checkout. `--pool=threads` is worse, not a
workaround. If a run dies this way, the file that never reported **is** the file that crashed:
the forks pool gives each test file its own child process. `scripts/flakeHunt.mjs`
(`npm run test:flake`) measures the rate and names that file. Full write-up, including two ruled
out suspects, in [docs/testing.md](docs/testing.md). Do not "fix" a flaky suite here with retries
or `--no-file-parallelism`.

## Conventions

**Always-on rules** (loaded every session, `.claude/rules/`):
- `bash-single-command.md` - one command per Bash tool call; no `&&` `||` `|` `;` or redirects.
- `text-formatting.md` - no em-dashes (U+2014) or `--` as punctuation in authored text.
- `typescript-style.md` - TypeScript strict mode; no `any` types; full descriptive names.
- `no-personal-info.md` - no usernames, emails, or machine paths in committed code (repo is
  public).

**Path-scoped rules:**
- `docs-stay-in-sync.md` - env vars / close codes / admission shape stay reflected in
  `.env.example` and README (`src/config.ts`, `src/closeCodes.ts`, `src/admission.ts`).
- `skill-authoring.md` - when to fork a skill (currently: never - every skill here is either a
  gated mutating workflow or a main-loop driver), and why a fan-out gets a dedicated read-only
  agent with its model and effort pinned rather than `general-purpose`
  (`.claude/skills/**`, `.claude/agents/**`).

### Workflow

- **Landing changes goes through a PR by default.** The board drives it: the **Testing**
  column runs `/pull-request` (commit, branch, push, create the PR, drive CI to green), the
  **Merge** column runs `/merge-pull-request` (merge, pull back to local `main`), and the
  **Release** column runs `/release` (promote the changelog, tag `vX.Y.Z`, ship). For a
  deliberate direct quick-push, use `/merge-back`.
- **Design is a person's gate, and most relay work skips it.** The **Design** column sits between
  To Do and Planning for the rare task whose result someone looks at: the `/admin` dashboard
  (`src/http/adminPage.ts`, previewed with `/preview`) or a docs figure. Everything else here is
  headless byte-forwarding with nothing to draw. Its agent draws a canvas as an artifact, revises
  it, and writes no feature code and no commits. It is the one column no agent line moves a card
  forward out of: the only way on is the owner typing `signed off` or dragging the card, read by
  the "On to Planning" row's Text match on the **owner's message** rather than the agent's last
  line (`"condition": { "text": { "from": "user", "patterns": [...] } }`). The agent's one outcome
  line, `Design: shelved`, sends the card back to To Do. Ported from the sibling `kangentic`
  board, with its throwaway Playwright capture spec dropped, since that tier is not ported here.
- **The board advances itself, on the last line of each turn.** Every column's
  "On agent turn end" rows in `kangentic.json` are Text matches read against the final line of
  the agent's message, so a card walks Executing -> Code Review -> Testing -> Merge -> Release ->
  Done without anyone dragging it. The lines are a contract, not prose:
  `Design: shelved`, `Findings: applied`, `Verdict: Ready` / `Verdict: Blocked`,
  `PR: ready to merge`, `PR: merged`, `PR: checks red`, and `Release: shipped`.
  `test/boardTurnEndContracts.test.ts` fails when a skill and the row that reads it drift apart,
  because nothing else would: a drifted card simply waits in its column forever. **Only the last line decides**, which is why
  `scripts/review-verdict.mjs` prints the blockers above the verdict. Printing no outcome line,
  or deliberately ending on a line no row matches, is how a skill leaves a card where it is for
  a person: `/code-review` does the latter with its `Needs owner:` line.
- **Planning approves its own plans.** The Planning column carries
  `"planApproval": "automatic"`, so a card that finishes planning moves itself to Executing
  (`planExitTarget`) instead of waiting on someone in the agent's terminal. That is the one
  step of the chain a turn-end Text match cannot carry, since the plan prompt is not a message
  line, and it is the setting this board shipped without and had to be fixed by hand. Only the
  plan prompt is answered: a question the planning agent asks still waits for a person.
- **Merging now ships, by way of the board.** A merge to `main` still only publishes an image,
  and only a `vX.Y.Z` tag deploys to the hosted instance, but the Merge column now advances a
  merged card straight to Release, so in practice landing work releases it. That was a
  deliberate choice (2026-11-21): the alternative, Merge going to Done with Release entered by
  hand, is what batches several merges into one version, and switching back is one
  `targetColumn` in `kangentic.json` plus this paragraph. `/release` is the only skill here that
  reaches real users - the deploy has a health gate and automatic rollback, but treat it with
  that in mind, and keep every `Release: shipped` precondition in that skill honest, since they
  are now what stands between a bad deploy and an archived card. A deploy that is not a release
  (rollback, redeploy, rollback drill) runs `deploy.yml` via `workflow_dispatch`, not a new tag.
- **To land a task without releasing it**, label it `no-release`. The Merge column's "Hold for a
  batch release" row reads the same `PR: merged` line but sends the card to Done instead, so a
  set of related tasks can land under one version rather than cutting one each. That matters
  more than it sounds: `/release` tags whatever `main` HEAD is at the time, so several tasks
  releasing in parallel produce one tag that sweeps in its siblings and leaves the rest finding
  an empty range. Batch them, then run one release task. Only the row's label filter and its
  position above "On to Release" keep the two apart, since a `move_to_column` ends the list.
- **To keep one task off the chain entirely**, set `automationsDisabled` on it
  (`kangentic_update_task`). An investigation or spike that should not end in a production
  deploy wants that; task #14 carries it. Note that a workflow task's `routeLast` will NOT hold
  a card back: an automation naming an explicit `targetColumn` never consults the task's route.
- A plain **local commit** goes through `/commit`: stages and commits on the current branch
  only, no push, no rebase. A bare "commit" / "commit changes" means `/commit`.
- `/commit`, `/pull-request`, `/merge-pull-request`, `/merge-back`, and `/release` all write
  conventional-commit messages.
- **`/code-review` converges in one pass and commits that pass.** It fixes every finding it
  verifies (Lows included), applies its recommended option on a decision and records the
  alternative, and ends with the **Ready** or **Blocked** verdict `scripts/review-verdict.mjs`
  computes from its `findings.json`. There is no "skipped" status: only work this session
  genuinely cannot do is `blocked`, and only Blocked sends a card back to Executing. **A pass
  files no board task.** An item outside the diff is fixed in the pass or becomes a `blocked`
  finding whose step reaches the task agent in the same task, and the verdict script refuses
  `followUps` and `followUpTask` outright. Both keys were ported here by mistake and a pass used
  them, which is what put task #24 on the board: a card nobody is working, while the card it came
  from moved on. A step only a person can do is that same finding plus `needsOwner`, which prints
  `Needs owner:` below the verdict and parks the card in Code Review rather than sending it to an
  agent that cannot clear it either. It commits
  its own pass locally under the `review` scope, never pushes, and never `git add -A` (it
  commits only what became dirty during the pass, so the task agent's unfinished work in the
  same worktree is left alone). Each review commit body carries a `Refuted:`/`Decisions:`
  ledger that the next pass reads back, so two passes cannot flip the same call without new
  evidence.
- `/test` runs the local gate; `/sync-docs` keeps the README/`.env.example`/CONTRIBUTING in
  sync with source.
- **No branch protection is configured on `main` yet** (unlike the sibling `kangentic` repo).
  `/merge-pull-request` therefore merges without `--admin`. If branch protection is added
  later, that skill needs a deliberate update, not a silent copy of the desktop repo's bypass.

**Not ported from the `kangentic` desktop repo:** everything Electron/HMR/IPC/PTY/UI-specific
(hmr-parity, ipc-auditor, session-debugger, migration-safety, platform-guard,
marketing-captures, and their corresponding rules) has no equivalent here - this repo has no
renderer, no IPC layer, no database, and no PTY sessions. If this project ever grows a surface
that needs analogous tooling, author it fresh for what this repo actually is, rather than
reimporting the desktop app's version wholesale.

That applies to `/code-review` too. Its convergence behavior, ledger, set-math commit, and
verdict script are ported; its **review-pack machinery is deliberately not**. The desktop repo
builds a sharded pack with `scripts/build-review-pack.mjs` because its diffs are large enough
that each finder re-reading them dominated the cost. Here the driver writes the diff straight to
`.kangentic/REVIEW_DIFF_*.tmp` with `git diff --output=` and the finders read that, which buys
the same gather-once property in a few lines. Also skipped, for want of the surface they audit:
the pack shards and since-review pack, the `test-builder` agent and the E2E tier, the
domain auditors, `scripts/review-eval/`, and the commitlint footer-cap fix (this repo runs no
commitlint). Reach for the pack script only if a relay diff ever gets big enough to need it.
