// Runs the analytics stack from analytics/compose.yml (the pinned images, a throwaway project) and
// checks the parts that would hurt to get wrong in production:
//   - setup.mjs: the three apps at their pinned ids and names in a team, the saved goals, the
//     team's four boards exactly as boardDefinitions() builds them, and a view-only MCP key that
//     reads the apps over /mcp and the boards and goals over REST; a second run changes nothing,
//     a plain run never overwrites a board or doubles a goal renamed in Umami, and
//     --update-boards restores both.
//   - a desktop-shaped /api/send lands with the install id as the session's distinct id only.
//   - the 13-month id swap: every count per app-day unchanged, no install id left before the
//     cutoff, nothing after the cutoff touched, the dry run changes nothing, and a rerun is a no-op.
//   - deleting one install removes its rows and nobody else's.
//   - the read-only role reads events and cannot read credentials or write.
//   - the identity guard stops both jobs when an unknown table carries a session id.
//   - a dump restores into a scratch database with the same row counts.
//
//   node --test analytics/test/
//
// Needs Docker. Linux (CI) works as is. On Docker Desktop, point ANALYTICS_TEST_DATA_DIR at a
// directory inside the Docker VM holding empty postgres/ and backups/ directories (Postgres
// cannot initdb on a Windows bind mount); analytics/README.md, "Testing", shows how.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BOARD_LAYOUTS,
  DESKTOP_WEBSITE_ID,
  GOALS,
  MOBILE_WEBSITE_ID,
  WEBSITE_WEBSITE_ID,
  boardDefinitions,
  createClient,
  printBoards,
  setup,
} from '../scripts/setup.mjs';

const analyticsDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectName = `analytics-test-${process.pid}`;
const port = process.env.ANALYTICS_TEST_PORT ?? '3311';
const baseUrl = `http://127.0.0.1:${port}`;
const workDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-test-'));
const envFile = path.join(workDirectory, '.env');
const secretsDirectory = path.join(workDirectory, 'secrets');

let dataDirectory = process.env.ANALYTICS_TEST_DATA_DIR;
if (!dataDirectory) {
  dataDirectory = path.join(workDirectory, 'data');
  fs.mkdirSync(path.join(dataDirectory, 'postgres'), { recursive: true });
  fs.mkdirSync(path.join(dataDirectory, 'backups'), { recursive: true });
  fs.chmodSync(path.join(dataDirectory, 'backups'), 0o777);
}

const composeEnvironment = {
  ...process.env,
  ANALYTICS_TEST_PORT: port,
  ANALYTICS_SECRETS_DIR: secretsDirectory,
  ANALYTICS_LABELS_SHA: 'test',
};

function compose(args, { input, allowFailure = false } = {}) {
  const result = spawnSync('docker', [
    'compose', '-p', projectName, '--env-file', envFile,
    '-f', path.join(analyticsDirectory, 'compose.yml'),
    '-f', path.join(analyticsDirectory, 'test', 'compose.test.yml'),
    ...args,
  ], { encoding: 'utf8', input, env: composeEnvironment, maxBuffer: 64 * 1024 * 1024 });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`docker compose ${args.join(' ')} exited ${result.status}\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

// psql in the jobs container, exactly as the box's scripts run it.
function jobs(args, options) {
  return compose(['--profile', 'jobs', 'run', '--rm', '-T', '--no-deps', 'jobs', ...args], options);
}
function sql(text) {
  return jobs(['psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', text]).stdout.trim();
}
function sqlFile(file, variables, { allowFailure = false } = {}) {
  const variableArgs = Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]);
  return jobs(['psql', '-X', '-v', 'ON_ERROR_STOP=1', ...variableArgs, '-f', `/sql/${file}`], { allowFailure });
}

async function waitForHealthy(service, timeoutMilliseconds) {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    const containerId = compose(['ps', '-q', service]).stdout.trim();
    if (containerId) {
      const health = spawnSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', containerId], { encoding: 'utf8' }).stdout.trim();
      if (health === 'healthy') return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  compose(['logs', '--tail', '50', service], { allowFailure: true });
  throw new Error(`${service} did not become healthy`);
}

const umamiPostgresPassword = crypto.randomBytes(18).toString('hex');
const adminPassword = crypto.randomBytes(12).toString('hex');
const mcpPassword = crypto.randomBytes(12).toString('hex');
const readerPassword = crypto.randomBytes(12).toString('hex');

before(async () => {
  fs.mkdirSync(secretsDirectory, { recursive: true });
  fs.writeFileSync(envFile, [
    `ANALYTICS_DB_PASSWORD=${umamiPostgresPassword}`,
    `UMAMI_APP_SECRET=${crypto.randomBytes(32).toString('hex')}`,
    `ANALYTICS_DATA_DIR=${dataDirectory}`,
    '',
  ].join('\n'));
  compose(['up', '-d', 'db', 'umami']);
  await waitForHealthy('db', 120_000);
  await waitForHealthy('umami', 240_000);
}, { timeout: 400_000 });

after(() => {
  compose(['--profile', 'jobs', 'down', '-v', '--remove-orphans'], { allowFailure: true });
  // Postgres owns its files as uid 70; remove them from inside a container.
  if (!process.env.ANALYTICS_TEST_DATA_DIR) {
    spawnSync('docker', ['run', '--rm', '-v', `${dataDirectory}:/data`, 'alpine:3', 'sh', '-c', 'rm -rf /data/postgres /data/backups'], { encoding: 'utf8' });
  }
  fs.rmSync(workDirectory, { recursive: true, force: true });
});

describe('setup.mjs', () => {
  let firstRun;
  const keyFile = path.join(workDirectory, 'mcp-key');
  const storedParameters = (boardName) => JSON.parse(sql(`SELECT parameters FROM board WHERE name = '${boardName}'`));

  test('creates the apps at their pinned ids, the goals, the team\'s four boards and a view-only MCP key', async () => {
    const logLines = [];
    firstRun = await setup({ baseUrl, adminPassword, mcpPassword, mcpKeyOut: keyFile, log: (line) => logLines.push(line) });
    assert.deepEqual(firstRun.websites, { desktop: DESKTOP_WEBSITE_ID, web: WEBSITE_WEBSITE_ID, mobile: MOBILE_WEBSITE_ID });
    assert.equal(
      sql(`SELECT string_agg(name || '=' || domain, ',' ORDER BY name) FROM website WHERE team_id = '${firstRun.teamId}' AND deleted_at IS NULL`),
      'Desktop=desktop.kangentic.com,Mobile=mobile.kangentic.com,Website=kangentic.com',
    );
    assert.equal(sql("SELECT count(*) FROM report WHERE type = 'goal'"), String(GOALS.length));
    assert.deepEqual(Object.keys(firstRun.goals).sort(), GOALS.map((goal) => goal.name).sort());
    // Owned by the team, so its members and the mcp key read them; no user owns a board.
    assert.equal(sql(`SELECT string_agg(name, ',' ORDER BY name) FROM board WHERE team_id = '${firstRun.teamId}'`), 'Desktop,Mobile,Overview,Website');
    assert.equal(sql('SELECT count(*) FROM board WHERE user_id IS NOT NULL'), '0');
    for (const definition of boardDefinitions({ websites: firstRun.websites, goals: firstRun.goals })) {
      assert.deepEqual(storedParameters(definition.name), { rows: definition.rows }, definition.name);
    }
    assert.equal(sql("SELECT role FROM \"user\" WHERE username = 'mcp'"), 'view-only');
    assert.equal(sql("SELECT count(*) FROM \"user\" WHERE username = 'admin' AND password LIKE '$2%'"), '1');
    assert.match(fs.readFileSync(keyFile, 'utf8'), /^umami_/);
  });

  test('a second run changes nothing', async () => {
    const logLines = [];
    const secondRun = await setup({ baseUrl, adminPassword, mcpPassword, mcpKeyOut: keyFile, log: (line) => logLines.push(line) });
    assert.deepEqual(secondRun, firstRun);
    assert.ok(logLines.every((line) => !/created|replaced|moved|added|renamed|updated/.test(line)), logLines.join('\n'));
    assert.equal(sql('SELECT count(*) FROM board'), '4');
    assert.equal(sql("SELECT count(*) FROM report WHERE type = 'goal'"), String(GOALS.length));
    assert.equal(sql('SELECT count(*) FROM api_key'), '1');
  });

  test('a plain run restores app names and leaves an edited board alone; --update-boards restores the board', async () => {
    const client = createClient(baseUrl);
    const asAdmin = { token: await client.login('admin', adminPassword) };
    await client.must('POST', `/api/websites/${WEBSITE_WEBSITE_ID}`, { ...asAdmin, body: { name: 'kangentic.com' } });
    await client.must('POST', `/api/boards/${firstRun.boards.Desktop}`, { ...asAdmin, body: { parameters: { rows: [] } } });

    const plainLines = [];
    const plainRun = await setup({ baseUrl, adminPassword, log: (line) => plainLines.push(line) });
    assert.deepEqual(plainRun, firstRun);
    assert.ok(plainLines.some((line) => line.startsWith('app web: renamed')), plainLines.join('\n'));
    assert.equal(sql("SELECT name FROM website WHERE domain = 'kangentic.com' AND deleted_at IS NULL"), 'Website');
    assert.deepEqual(storedParameters('Desktop'), { rows: [] }, 'a plain run never overwrites a board');

    const updateLines = [];
    const updateRun = await setup({ baseUrl, adminPassword, updateBoards: true, log: (line) => updateLines.push(line) });
    assert.deepEqual(updateRun, firstRun, 'the update keeps every board and goal id');
    assert.deepEqual(updateLines.filter((line) => /updated|created|renamed/.test(line)), ['board Desktop: updated to the layout']);
    const desktop = boardDefinitions({ websites: firstRun.websites, goals: firstRun.goals }).find((board) => board.name === 'Desktop');
    assert.deepEqual(storedParameters('Desktop'), { rows: desktop.rows });
    assert.equal(sql('SELECT count(*) FROM board'), '4');

    assert.deepEqual(await printBoards({ baseUrl, adminPassword }), BOARD_LAYOUTS);
  });

  test('a goal renamed or counting another event is found again, never doubled; --update-boards restores it', async () => {
    const renamedGoalId = firstRun.goals['Finished a task'];
    const redirectedGoalId = firstRun.goals['Hit an error'];
    const websiteBoardId = firstRun.boards.Website;
    // The drift is made in the database, so the goal endpoint --update-boards calls is not also
    // the one that set the test up.
    sql(`UPDATE report SET name = 'Tasks finished' WHERE report_id = '${renamedGoalId}'`);
    sql(`UPDATE report SET parameters = '{"type":"event","value":"app_crash"}' WHERE report_id = '${redirectedGoalId}'`);
    sql(`UPDATE board SET description = 'Edited in Umami' WHERE board_id = '${websiteBoardId}'`);
    const goalName = (goalId) => sql(`SELECT name FROM report WHERE report_id = '${goalId}'`);
    const goalEvent = (goalId) => sql(`SELECT parameters->>'value' FROM report WHERE report_id = '${goalId}'`);

    const plainLines = [];
    const plainRun = await setup({ baseUrl, adminPassword, log: (line) => plainLines.push(line) });
    assert.deepEqual(plainRun, firstRun, 'the renamed goal is adopted, not created again');
    assert.equal(sql("SELECT count(*) FROM report WHERE type = 'goal'"), String(GOALS.length));
    assert.deepEqual(plainLines.filter((line) => /^(goal|board) /.test(line) && !line.endsWith('matches the layout')), [
      'goal Finished a task: found as "Tasks finished", the one goal counting task_complete; left as named (--update-boards renames it back)',
      'goal Hit an error: counts {"type":"event","value":"app_crash"}, not event app_error; left as is (--update-boards rewrites it)',
      'board Website: differs from the layout, left as is (--update-boards rewrites it, --print-boards shows it)',
    ]);
    assert.equal(goalName(renamedGoalId), 'Tasks finished');
    assert.equal(goalEvent(redirectedGoalId), 'app_crash');

    const updateLines = [];
    const updateRun = await setup({ baseUrl, adminPassword, updateBoards: true, log: (line) => updateLines.push(line) });
    assert.deepEqual(updateRun, firstRun);
    assert.deepEqual(updateLines.filter((line) => /updated|created|renamed/.test(line)), [
      'goal Finished a task: renamed back from "Tasks finished"',
      'goal Hit an error: updated to event app_error',
      'board Website: updated to the layout',
    ]);
    assert.equal(goalName(renamedGoalId), 'Finished a task');
    assert.equal(goalEvent(redirectedGoalId), 'app_error');
    assert.equal(sql("SELECT count(*) FROM report WHERE type = 'goal'"), String(GOALS.length));
    const websiteLayout = BOARD_LAYOUTS.find((layout) => layout.name === 'Website');
    assert.equal(sql(`SELECT description FROM board WHERE board_id = '${websiteBoardId}'`), websiteLayout.description);
  });

  test('the MCP key lists the three apps and nothing else answers to it', async () => {
    const key = fs.readFileSync(keyFile, 'utf8').trim();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${key}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'list_websites',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'list_websites',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'analytics-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.ok(text.includes(DESKTOP_WEBSITE_ID), text);
    assert.ok(text.includes(firstRun.websites.web) && text.includes(firstRun.websites.mobile), text);
    // The key cannot change anything: a view-only user cannot create an app.
    const createAttempt = await fetch(`${baseUrl}/api/websites`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ name: 'nope', domain: 'nope.example' }),
    });
    assert.notEqual(createAttempt.status, 200);
  });

  test('the MCP key reads the team\'s boards and the goals admin saved, and cannot change a board', async () => {
    const key = fs.readFileSync(keyFile, 'utf8').trim();
    const asKey = { headers: { authorization: `Bearer ${key}` } };
    const teamBoards = await fetch(`${baseUrl}/api/teams/${firstRun.teamId}/boards?pageSize=100`, asKey);
    const teamBoardsText = await teamBoards.text();
    assert.equal(teamBoards.status, 200, teamBoardsText);
    assert.deepEqual(JSON.parse(teamBoardsText).data.map((board) => board.name).sort(), ['Desktop', 'Mobile', 'Overview', 'Website']);
    const board = await fetch(`${baseUrl}/api/boards/${firstRun.boards.Desktop}`, asKey);
    assert.equal(board.status, 200, await board.text());
    // A Goal panel loads its saved goal as the viewer: one admin saved must resolve for a
    // view-only team member.
    const goalName = 'Started an agent session';
    const goal = await fetch(`${baseUrl}/api/websites/${DESKTOP_WEBSITE_ID}/goals/${firstRun.goals[goalName]}`, asKey);
    const goalText = await goal.text();
    assert.equal(goal.status, 200, goalText);
    assert.equal(JSON.parse(goalText).name, goalName);
    const editAttempt = await fetch(`${baseUrl}/api/boards/${firstRun.boards.Desktop}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ name: 'nope' }),
    });
    assert.notEqual(editAttempt.status, 200);
  });
});

describe('a desktop-shaped event', () => {
  test('lands with the install id as the distinct id and nowhere in event data', async () => {
    const installId = 'f'.repeat(32);
    const send = (payload) => fetch(`${baseUrl}/api/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        'cf-connecting-ip': '203.0.113.7',
        'cf-ipcountry': 'DE',
      },
      body: JSON.stringify({ type: 'event', payload }),
    });
    const common = {
      website: DESKTOP_WEBSITE_ID,
      hostname: 'desktop.kangentic.com',
      url: '/0.70.0',
      title: 'Kangentic 0.70.0',
      language: 'en-GB',
      id: installId,
    };
    // The page view is dated 40 days back, so the two land in different UTC months: with the
    // fixed SALT_ROTATION they are still one session (one user), where Umami's default monthly
    // salt would make them two.
    const fortyDaysAgo = Math.floor(Date.now() / 1000) - 40 * 24 * 3600;
    for (const payload of [{ ...common, timestamp: fortyDaysAgo }, { ...common, name: 'app_launch', data: { osName: 'Windows', osVersion: '10.0.26100' } }]) {
      const response = await send(payload);
      assert.equal(response.status, 200, await response.text());
    }
    assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id = '${installId}' AND website_id = '${DESKTOP_WEBSITE_ID}' AND country = 'DE' AND os = 'Windows 10'`), '1');
    assert.equal(sql(`SELECT count(*) FROM website_event e JOIN session s USING (session_id) WHERE s.distinct_id = '${installId}'`), '2');
    assert.equal(sql(`SELECT count(DISTINCT date_trunc('month', created_at AT TIME ZONE 'UTC')) FROM website_event`), '2');
    assert.equal(sql(`SELECT count(DISTINCT session_id) FROM website_event`), '1');
    assert.equal(sql(`SELECT uuid_extract_version(session_id) FROM session WHERE distinct_id = '${installId}'`), '5');
    assert.equal(sql("SELECT string_agg(data_key || '=' || coalesce(string_value, ''), ',' ORDER BY data_key) FROM event_data"), 'osName=Windows,osVersion=10.0.26100');
    assert.equal(sql(`SELECT count(*) FROM event_data WHERE string_value = '${installId}'`), '0');
    assert.equal(sql(`SELECT count(*) FROM session_data`), '0');

    sqlFile('delete-install.sql', { install_id: installId, dry_run: 'false' });
    assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id = '${installId}'`), '0');
    assert.equal(sql('SELECT count(*) FROM website_event'), '0');
    assert.equal(sql('SELECT count(*) FROM event_data'), '0');
  });
});

describe('the 13-month id swap', () => {
  const website = '11111111-1111-4111-8111-111111111111';
  const cutoff = '2025-01-01T00:00:00Z';
  const install = { a: 'a'.repeat(32), b: 'b'.repeat(32), d: 'd'.repeat(32) };
  // a, b, d carry install ids. c is a random (version 4) id with no install id: one the swap
  // itself minted, which ties nothing. f is a site visitor whose id Umami derived (version 5),
  // and with the fixed salt it spans the cutoff.
  const session = {
    a: 'aaaaaaaa-0000-4000-8000-000000000001',
    b: 'bbbbbbbb-0000-4000-8000-000000000002',
    c: 'cccccccc-0000-4000-8000-000000000003',
    d: 'dddddddd-0000-4000-8000-000000000004',
    f: 'ffffffff-0000-5000-8000-000000000006',
  };
  const visit = (letter, number) => `${letter.repeat(8)}-1111-4000-8000-00000000000${number}`;
  const event = (number) => `eeeeeeee-0000-4000-8000-${String(number).padStart(12, '0')}`;

  const countsByDay = `
    SELECT string_agg(line, ';' ORDER BY line) FROM (
      SELECT website_id || ' ' || date_trunc('day', created_at AT TIME ZONE 'UTC')::date || ' ' || count(*) || ' ' || count(DISTINCT session_id) || ' ' || count(DISTINCT visit_id) AS line
      FROM website_event GROUP BY website_id, date_trunc('day', created_at AT TIME ZONE 'UTC')
    ) AS days`;
  const fingerprint = () => sql(`
    SELECT md5(string_agg(row_text, '|' ORDER BY row_text)) FROM (
      SELECT 'e ' || event_id || session_id || visit_id || created_at AS row_text FROM website_event
      UNION ALL SELECT 's ' || session_id || coalesce(distinct_id, '-') || created_at FROM session
      UNION ALL SELECT 'd ' || session_data_id || session_id || coalesce(distinct_id, '-') FROM session_data
      UNION ALL SELECT 'l ' || session_id || distinct_id FROM session_link
      UNION ALL SELECT 'x ' || event_id || session_id || visit_id FROM error_event
    ) AS everything`);

  let countsBefore;
  let afterCutoffBefore;

  before(() => {
    const sessionRow = (id, distinctId, createdAt) =>
      `('${id}', '${website}', 'chrome', 'Windows 10', 'desktop', '', 'en-US', 'DE', '', '', '${createdAt}', ${distinctId ? `'${distinctId}'` : 'NULL'})`;
    const eventRow = (id, sessionId, visitId, createdAt, name) =>
      `('${id}', '${website}', '${sessionId}', '${visitId}', '${createdAt}', '/0.60.0', ${name ? 2 : 1}, ${name ? `'${name}'` : 'NULL'}, 'desktop.kangentic.com')`;
    sql(`
      INSERT INTO session (session_id, website_id, browser, os, device, screen, language, country, region, city, created_at, distinct_id) VALUES
        ${sessionRow(session.a, install.a, '2024-11-03T10:00:00Z')},
        ${sessionRow(session.b, install.b, '2024-12-10T09:00:00Z')},
        ${sessionRow(session.c, null, '2024-12-11T09:00:00Z')},
        ${sessionRow(session.d, install.d, '2025-03-01T09:00:00Z')},
        ${sessionRow(session.f, null, '2024-12-20T15:00:00Z')};
      INSERT INTO website_event (event_id, website_id, session_id, visit_id, created_at, url_path, event_type, event_name, hostname) VALUES
        ${eventRow(event(1), session.a, visit('a', 1), '2024-11-03T10:00:00Z')},
        ${eventRow(event(2), session.a, visit('a', 1), '2024-11-03T10:05:00Z', 'app_launch')},
        ${eventRow(event(3), session.a, visit('a', 2), '2024-11-04T11:00:00Z')},
        ${eventRow(event(4), session.a, visit('a', 3), '2025-02-01T08:00:00Z')},
        ${eventRow(event(5), session.a, visit('a', 3), '2025-02-01T08:10:00Z', 'task_created')},
        ${eventRow(event(6), session.b, visit('b', 1), '2024-12-10T09:00:00Z')},
        ${eventRow(event(7), session.b, visit('b', 1), '2024-12-10T09:30:00Z', 'app_launch')},
        ${eventRow(event(8), session.c, visit('c', 1), '2024-12-11T09:00:00Z')},
        ${eventRow(event(9), session.d, visit('d', 1), '2025-03-01T09:00:00Z')},
        ${eventRow(event(10), session.f, visit('f', 1), '2024-12-20T15:00:00Z')},
        ${eventRow(event(11), session.f, visit('f', 2), '2025-02-10T15:00:00Z')};
      INSERT INTO event_data (event_data_id, website_id, website_event_id, data_key, string_value, data_type, created_at) VALUES
        (gen_random_uuid(), '${website}', '${event(2)}', 'osName', 'Windows', 1, '2024-11-03T10:05:00Z'),
        (gen_random_uuid(), '${website}', '${event(5)}', 'kind', 'manual', 1, '2025-02-01T08:10:00Z');
      INSERT INTO session_data (session_data_id, website_id, session_id, data_key, string_value, data_type, created_at, distinct_id) VALUES
        (gen_random_uuid(), '${website}', '${session.a}', 'plan', 'old', 1, '2024-11-03T10:00:00Z', '${install.a}'),
        (gen_random_uuid(), '${website}', '${session.a}', 'seat', 'new', 1, '2025-02-01T08:00:00Z', '${install.a}');
      INSERT INTO session_link (website_id, session_id, distinct_id, created_at) VALUES
        ('${website}', '${session.a}', '${install.a}', '2024-11-03T10:00:00Z'),
        ('${website}', '${session.b}', '${install.b}', '2024-12-10T09:00:00Z');
      INSERT INTO error_event (website_id, event_id, issue_id, session_id, visit_id, created_at, name, message, stack, frames, tags, handled, url_path, release, environment, browser, os, device) VALUES
        ('${website}', gen_random_uuid(), gen_random_uuid(), '${session.b}', '${visit('b', 1)}', '2024-12-10T09:31:00Z', 'Error', 'boom', '', '[]', '{}', true, '/0.60.0', '0.60.0', 'production', 'chrome', 'Windows 10', 'desktop');
    `);
    countsBefore = sql(`${countsByDay}`);
    afterCutoffBefore = sql(`SELECT string_agg(concat_ws(':', event_id, session_id, visit_id), ',' ORDER BY event_id) FROM website_event WHERE created_at >= '${cutoff}'`);
  });

  test('a dry run changes nothing', () => {
    const before = fingerprint();
    const output = sqlFile('rekey-aged-installs.sql', { dry_run: 'true', cutoff }).stdout;
    assert.match(output, /dry run: rolling back/);
    assert.equal(fingerprint(), before);
  });

  test('moves every linkable event before the cutoff to a fresh id and keeps every count', () => {
    sqlFile('rekey-aged-installs.sql', { dry_run: 'false', cutoff });
    assert.equal(sql(countsByDay), countsBefore);
    assert.equal(sql(`SELECT count(*) FROM website_event e JOIN session s USING (session_id) WHERE e.created_at < '${cutoff}' AND s.distinct_id IS NOT NULL`), '0');
    assert.equal(sql(`SELECT count(*) FROM website_event WHERE created_at < '${cutoff}' AND session_id IN ('${session.a}', '${session.b}', '${session.f}')`), '0');
    assert.equal(sql(`SELECT count(*) FROM website_event WHERE created_at < '${cutoff}' AND visit_id IN ('${visit('a', 1)}', '${visit('a', 2)}', '${visit('b', 1)}', '${visit('f', 1)}')`), '0');
    assert.equal(sql(`SELECT count(*) FROM website_event WHERE created_at < '${cutoff}' AND uuid_extract_version(session_id) = 5`), '0');
    // Three old sessions became three new ones, never merged into one.
    assert.equal(sql(`SELECT count(DISTINCT session_id) FROM website_event WHERE created_at < '${cutoff}' AND session_id <> '${session.c}'`), '3');
    // The random session and everything after the cutoff are untouched.
    assert.equal(sql(`SELECT count(*) FROM website_event WHERE session_id = '${session.c}'`), '1');
    assert.equal(sql(`SELECT string_agg(concat_ws(':', event_id, session_id, visit_id), ',' ORDER BY event_id) FROM website_event WHERE created_at >= '${cutoff}'`), afterCutoffBefore);
    // B lived wholly before the cutoff: its session row (the install id) is gone. A and F
    // straddled it: their rows stay, now dated by their first remaining event.
    assert.equal(sql(`SELECT count(*) FROM session WHERE session_id = '${session.b}'`), '0');
    assert.equal(sql(`SELECT created_at AT TIME ZONE 'UTC' FROM session WHERE session_id = '${session.a}'`), '2025-02-01 08:00:00');
    assert.equal(sql(`SELECT created_at AT TIME ZONE 'UTC' FROM session WHERE session_id = '${session.f}'`), '2025-02-10 15:00:00');
    assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id IS NULL AND uuid_extract_version(session_id) = 4 AND session_id <> '${session.c}'`), '3');
    // Identify data follows its events without the id. B's link went with its session; A's
    // stays, and now ties A only to its rows after the cutoff.
    assert.equal(sql(`SELECT count(*) FROM session_data WHERE created_at < '${cutoff}' AND (distinct_id IS NOT NULL OR session_id = '${session.a}')`), '0');
    assert.equal(sql(`SELECT count(*) FROM session_data WHERE created_at >= '${cutoff}' AND distinct_id = '${install.a}' AND session_id = '${session.a}'`), '1');
    assert.equal(sql(`SELECT count(*) FROM session_link WHERE distinct_id = '${install.b}'`), '0');
    assert.equal(sql(`SELECT string_agg(session_id::text, ',') FROM session_link`), session.a);
    assert.equal(sql(`SELECT count(*) FROM session_link l JOIN website_event e USING (session_id) WHERE e.created_at < '${cutoff}'`), '0');
    // Event data stays on its event; the error moved with its visit.
    assert.equal(sql(`SELECT count(*) FROM event_data d JOIN website_event e ON e.event_id = d.website_event_id`), '2');
    assert.equal(sql(`SELECT count(*) FROM error_event x JOIN website_event e ON e.visit_id = x.visit_id AND e.session_id = x.session_id`), '2');
  });

  test('a second run moves nothing', () => {
    const before = fingerprint();
    const output = sqlFile('rekey-aged-installs.sql', { dry_run: 'false', cutoff }).stdout;
    assert.match(output, /\n\s*0 \|\s*0 \|\s*0 \|\s*0\s*\n/);
    assert.equal(fingerprint(), before);
  });

  test('deleting an install removes its remaining rows and no one else\'s', () => {
    const others = sql(`SELECT count(*) FROM website_event WHERE session_id <> '${session.a}'`);
    const dryRun = sqlFile('delete-install.sql', { install_id: install.a, dry_run: 'true' }).stdout;
    assert.match(dryRun, /website_event\s*\|\s*2/);
    assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id = '${install.a}'`), '1');

    sqlFile('delete-install.sql', { install_id: install.a, dry_run: 'false' });
    assert.equal(sql(`SELECT count(*) FROM session WHERE session_id = '${session.a}'`), '0');
    assert.equal(sql(`SELECT count(*) FROM website_event WHERE session_id = '${session.a}'`), '0');
    assert.equal(sql(`SELECT count(*) FROM session_data WHERE distinct_id = '${install.a}'`), '0');
    assert.equal(sql(`SELECT count(*) FROM session_link WHERE distinct_id = '${install.a}'`), '0');
    assert.equal(sql(`SELECT count(*) FROM event_data WHERE data_key = 'kind'`), '0');
    assert.equal(sql(`SELECT count(*) FROM website_event`), others);
    assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id = '${install.d}'`), '1');
  });

  test('the identity guard stops both jobs when an unknown table carries a session id', () => {
    sql('CREATE TABLE new_thing (session_id uuid)');
    try {
      const rekey = sqlFile('rekey-aged-installs.sql', { dry_run: 'true', cutoff }, { allowFailure: true });
      assert.notEqual(rekey.status, 0);
      assert.match(rekey.stderr, /identity guard: new_thing\.session_id/);
      const remove = sqlFile('delete-install.sql', { install_id: install.d, dry_run: 'false' }, { allowFailure: true });
      assert.notEqual(remove.status, 0);
      assert.equal(sql(`SELECT count(*) FROM session WHERE distinct_id = '${install.d}'`), '1');
    } finally {
      sql('DROP TABLE new_thing');
    }
  });
});

describe('the read-only role', () => {
  before(() => {
    compose(['--profile', 'jobs', 'run', '--rm', '-T', '--no-deps', '-e', `ANALYTICS_READER_PASSWORD=${readerPassword}`, 'jobs',
      'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '/sql/reader-role.sql']);
  });
  const asReader = (text) => compose(['--profile', 'jobs', 'run', '--rm', '-T', '--no-deps',
    '-e', 'PGUSER=umami_reader', '-e', `PGPASSWORD=${readerPassword}`, 'jobs',
    'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-c', text], { allowFailure: true });

  test('reads events', () => {
    const result = asReader('SELECT count(*) >= 0 FROM website_event');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 't');
  });
  test('cannot read credentials', () => {
    for (const table of ['"user"', 'api_key']) {
      const result = asReader(`SELECT count(*) FROM ${table}`);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /permission denied/);
    }
  });
  test('cannot write', () => {
    const result = asReader(`DELETE FROM website_event`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /read-only transaction|permission denied/);
  });
  test('applying it again is a no-op', () => {
    compose(['--profile', 'jobs', 'run', '--rm', '-T', '--no-deps', '-e', `ANALYTICS_READER_PASSWORD=${readerPassword}`, 'jobs',
      'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '/sql/reader-role.sql']);
    assert.equal(asReader('SELECT 1').stdout.trim(), '1');
  });
});

describe('backup and restore', () => {
  test('a custom-format dump restores into a scratch database with the same row counts', () => {
    jobs(['pg_dump', '--format=custom', '--compress=6', '--file=/backups/test.dump']);
    jobs(['pg_restore', '--list', '/backups/test.dump']);
    sql('DROP DATABASE IF EXISTS umami_restore_check');
    jobs(['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', 'CREATE DATABASE umami_restore_check']);
    jobs(['pg_restore', '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '-d', 'umami_restore_check', '/backups/test.dump']);
    const counts = (database) => jobs(['psql', '-X', '-At', '-d', database, '-c',
      "SELECT string_agg(relname || '=' || n_live_tup, ',' ORDER BY relname) FROM pg_stat_user_tables"]).stdout.trim();
    const exact = (database) => ['session', 'website_event', 'event_data', 'session_data', 'website', 'board', 'user', 'api_key', 'team']
      .map((table) => `${table}=${jobs(['psql', '-X', '-At', '-d', database, '-c', `SELECT count(*) FROM "${table}"`]).stdout.trim()}`)
      .join(',');
    assert.ok(counts('umami_restore_check'));
    assert.equal(exact('umami_restore_check'), exact('umami'));
    jobs(['psql', '-X', '-q', '-d', 'postgres', '-c', 'DROP DATABASE umami_restore_check']);
  });
});
