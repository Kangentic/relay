// The fence and isolation invariants of analytics/compose.yml, and the label file against the
// pinned Umami image. Each assertion is a promise analytics/README.md makes about how the stack
// sits next to the relay; this is what keeps a later edit from quietly breaking one.
//
//   node --test analytics/test/compose.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const analyticsDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEBIBYTE = 1024 * 1024;

// The most the analytics containers may hold together (analytics/README.md, "The fence"). It is a
// decision about the relay's headroom, not a tuning knob: raise it only with the owner.
export const FENCE_TOTAL_MIB = 560;

function resolvedConfig() {
  const result = spawnSync('docker', ['compose', '-f', path.join(analyticsDirectory, 'compose.yml'), '--profile', 'jobs', 'config', '--format', 'json'], {
    encoding: 'utf8',
    env: { ...process.env, ANALYTICS_DB_PASSWORD: 'x', UMAMI_APP_SECRET: 'x', ANALYTICS_LABELS_SHA: 'x' },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const config = resolvedConfig();
const services = Object.entries(config.services);
const longRunning = services.filter(([, service]) => !service.profiles?.length);

test('is its own compose project, never the relay\'s', () => {
  assert.equal(config.name, 'analytics');
  for (const [, service] of services) {
    assert.ok(!service.container_name, 'a fixed container_name could collide with the relay project');
    assert.ok(!service.network_mode, 'analytics stays on its own network');
    assert.ok(!service.networks || Object.keys(service.networks).every((name) => name === 'default'), 'no shared networks');
  }
  assert.ok(!config.networks || Object.values(config.networks).every((network) => !network.external), 'no external network');
});

test('opens no port on the box', () => {
  for (const [name, service] of services) {
    assert.ok(!service.ports?.length, `${name} publishes a port`);
  }
});

test('every service has a hard memory cap with no swap, and the long-running ones fit the fence', () => {
  let total = 0;
  for (const [name, service] of services) {
    assert.ok(service.mem_limit, `${name} has no mem_limit`);
    assert.equal(String(service.memswap_limit), String(service.mem_limit), `${name} may swap`);
    assert.equal(service.oom_score_adj, 1000, `${name} must be the kernel's first choice in a host OOM`);
    assert.ok(service.cpu_shares && service.cpu_shares < 1024, `${name} must yield the CPU to the relay`);
    assert.ok(service.pids_limit > 0, `${name} has no pids_limit`);
    assert.equal(service.logging?.driver, 'json-file', `${name} logs are not rotated`);
  }
  for (const [, service] of longRunning) total += Number(service.mem_limit) / MEBIBYTE;
  assert.ok(total <= FENCE_TOTAL_MIB, `the long-running services sum to ${total} MiB, over the ${FENCE_TOTAL_MIB} MiB fence`);
});

test('Postgres never starts on the root disk', () => {
  const dataMount = config.services.db.volumes.find((volume) => volume.target === '/var/lib/postgresql/data');
  assert.equal(dataMount.type, 'bind');
  assert.equal(dataMount.bind?.create_host_path, false);
});

test('the session salt is fixed, so an install is one user across months', () => {
  // Umami rotates the salt monthly when SALT_ROTATION is empty and on the period when it names
  // one; anything else is a fixed salt. A rotating salt counts every install once per period.
  const saltRotation = String(config.services.umami.environment?.SALT_ROTATION ?? '').trim();
  assert.ok(saltRotation, 'SALT_ROTATION is empty, so Umami rotates the salt monthly');
  assert.ok(!['day', 'daily', 'week', 'weekly', 'month', 'monthly'].includes(saltRotation.toLowerCase()), `SALT_ROTATION=${saltRotation} rotates`);
});

test('every icon comes from kangentic.com\'s /app-icons/, keyed by Umami\'s {{domain}} placeholder', () => {
  // analytics/README.md, "Boards" > "App icons": kangentic.com serves the app marks for the three
  // app domains there and sends every other domain to DuckDuckGo. A typo in the placeholder blanks
  // every icon on every board.
  assert.equal(config.services.umami.environment?.FAVICON_URL, 'https://kangentic.com/app-icons/{{domain}}');
});

test('images are pinned by digest', () => {
  for (const [name, service] of services) {
    assert.match(service.image, /:[^@]+@sha256:[0-9a-f]{64}$/, `${name} is not pinned to a tag and digest`);
  }
});

test('the label file is the pinned image\'s English with only the intended changes', () => {
  const image = config.services.umami.image;
  const containerName = `analytics-labels-${process.pid}`;
  const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-labels-'));
  const originalPath = path.join(workDirectory, 'en-US.json');
  try {
    assert.equal(spawnSync('docker', ['create', '--name', containerName, image], { encoding: 'utf8' }).status, 0);
    const copy = spawnSync('docker', ['cp', `${containerName}:/app/public/intl/messages/en-US.json`, originalPath], { encoding: 'utf8' });
    assert.equal(copy.status, 0, copy.stderr);
    const original = JSON.parse(fs.readFileSync(originalPath, 'utf8'));
    const renamed = JSON.parse(fs.readFileSync(path.join(analyticsDirectory, 'umami', 'en-GB.json'), 'utf8'));
    const keys = (messages) => Object.entries(messages).flatMap(([group, entries]) => Object.keys(entries).map((key) => `${group}.${key}`)).sort();
    assert.deepEqual(keys(renamed), keys(original), 'regenerate en-GB.json with rename-websites.mjs for this Umami version');
    assert.equal(renamed.label.visitors, 'Users');
    assert.equal(renamed.label['unique-visitors'], 'Unique users');
    assert.equal(renamed.label.visits, 'Sessions');
    assert.equal(renamed.label['visit-duration'], 'Session length');
    assert.equal(renamed.label['views-per-visit'], 'Views per session');
    assert.equal(renamed.label['per-visitor'], 'per user');
    assert.equal(renamed.label.views, original.label.views);
    assert.equal(renamed.message['active-users'], '{x} current {x, plural, one {user} other {users}}');
    const visibleWebsite = Object.values(renamed).flatMap((entries) => Object.values(entries)).filter((value) => /website/i.test(value));
    assert.deepEqual(visibleWebsite, [], 'a label still says website');
  } finally {
    spawnSync('docker', ['rm', containerName], { encoding: 'utf8' });
    fs.rmSync(workDirectory, { recursive: true, force: true });
  }
});
