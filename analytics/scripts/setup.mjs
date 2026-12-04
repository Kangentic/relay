// One-time (and re-runnable) Umami setup, run from a workstation over an SSH port forward before
// the tunnel exists. See analytics/README.md, "First stand-up".
//
//   ssh -N -L 3310:<umami container ip>:3000 relay-prod        (the README shows how to find it)
//   UMAMI_URL=http://127.0.0.1:3310 \
//   UMAMI_ADMIN_PASSWORD=<new admin password> \
//   UMAMI_MCP_PASSWORD=<password for the mcp user> \
//   node analytics/scripts/setup.mjs --mcp-key-out <file>
//
// Converges, never clobbers:
//   1. The stock admin/umami login gets UMAMI_ADMIN_PASSWORD. Later runs log in with it.
//   2. A team, "Kangentic", owns the three apps, so a view-only member can read them.
//   3. The three apps. Desktop has the fixed id the desktop app ships as a constant.
//   4. The "Daily" and "All products" boards, created only when no board has that name (so an
//      owner's later edits survive a re-run).
//   5. A view-only `mcp` user in the team, and one API key for it named "claude-mcp", written
//      to --mcp-key-out (mode 0600) the one time Umami shows it. MCP (/mcp) takes API keys only;
//      a view-only key cannot create, change or delete anything.
// Prints the app ids as JSON at the end.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isEntrypoint } from '../../scripts/lib/is-entrypoint.mjs';

export const DESKTOP_WEBSITE_ID = '7c1d6b0e-3f5a-4e2b-9a61-2d8c4f0b9e37';
export const TEAM_NAME = 'Kangentic';
export const MCP_USERNAME = 'mcp';
export const MCP_KEY_NAME = 'claude-mcp';
export const APPS = [
  { key: 'desktop', id: DESKTOP_WEBSITE_ID, name: 'Kangentic desktop', domain: 'desktop.kangentic.com' },
  { key: 'web', name: 'kangentic.com', domain: 'kangentic.com' },
  { key: 'mobile', name: 'Kangentic mobile', domain: 'mobile.kangentic.com' },
];

const newId = () => crypto.randomUUID();
const panel = (type, entityId, title, props) => ({
  id: newId(),
  size: 0,
  component: { type, title, entityId, entityType: 'website', description: '', ...(props ? { props } : {}) },
});
const row = (size, ...columns) => ({
  id: newId(),
  size,
  columns: columns.map((column) => ({ ...column, size: 100 / columns.length })),
});

// The two boards from the #1310 design trial: "Daily" laid out like the Aptabase dashboard the
// desktop team reads today, and "All products" with the three apps side by side.
export function boardDefinitions(ids) {
  const { desktop, mobile, web } = ids;
  return [
    {
      name: 'Daily',
      description: 'Desktop at a glance: users, countries, OS, events, versions',
      rows: [
        row(22, panel('WebsiteMetricsBar', desktop, 'Kangentic desktop')),
        row(40, panel('WebsiteChart', desktop, 'Users')),
        row(48,
          panel('MetricsTable', desktop, 'Countries', { type: 'country', limit: 10 }),
          panel('MetricsTable', desktop, 'Operating systems', { type: 'os', limit: 10 })),
        row(48,
          panel('MetricsTable', desktop, 'Events', { type: 'event', limit: 10 }),
          panel('MetricsTable', desktop, 'App versions', { type: 'path', limit: 10 })),
      ],
    },
    {
      name: 'All products',
      description: 'Desktop, mobile and kangentic.com',
      rows: [
        row(26,
          panel('WebsiteMetricsBar', desktop, 'Desktop'),
          panel('WebsiteMetricsBar', mobile, 'Mobile'),
          panel('WebsiteMetricsBar', web, 'kangentic.com')),
        row(40,
          panel('WebsiteChart', desktop, 'Desktop users'),
          panel('WebsiteChart', mobile, 'Mobile users'),
          panel('WebsiteChart', web, 'Site visitors')),
        row(48,
          panel('MetricsTable', desktop, 'Desktop countries', { type: 'country', limit: 10 }),
          panel('MetricsTable', mobile, 'Mobile OS', { type: 'os', limit: 10 }),
          panel('MetricsTable', web, 'Referrers', { type: 'referrer', limit: 10 })),
      ],
    },
  ];
}

const listOf = (body) => (Array.isArray(body) ? body : (body?.data ?? []));

export function createClient(baseUrl) {
  async function call(method, path, { token, body } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: response.status, ok: response.ok, body: parsed };
  }
  async function must(method, path, options) {
    const result = await call(method, path, options);
    if (!result.ok) {
      throw new Error(`${method} ${path} answered ${result.status}: ${JSON.stringify(result.body)}`);
    }
    return result.body;
  }
  async function login(username, password) {
    const result = await call('POST', '/api/auth/login', { body: { username, password } });
    return result.ok ? result.body.token : null;
  }
  return { call, must, login };
}

export async function setup({ baseUrl, adminPassword, mcpPassword, mcpKeyOut, log = console.log }) {
  if (!adminPassword || adminPassword.length < 12) throw new Error('UMAMI_ADMIN_PASSWORD must be at least 12 characters');
  const client = createClient(baseUrl);

  // 1. Admin password.
  let adminToken = await client.login('admin', adminPassword);
  if (!adminToken) {
    const stockToken = await client.login('admin', 'umami');
    if (!stockToken) throw new Error('admin login failed with both UMAMI_ADMIN_PASSWORD and the stock password');
    await client.must('POST', '/api/me/password', {
      token: stockToken,
      body: { currentPassword: 'umami', newPassword: adminPassword },
    });
    adminToken = await client.login('admin', adminPassword);
    if (!adminToken) throw new Error('admin login failed right after the password change');
    log('admin: stock password replaced');
  } else {
    log('admin: password already set');
  }
  const asAdmin = { token: adminToken };

  // 2. The team.
  const teams = listOf(await client.must('GET', '/api/teams?pageSize=100', asAdmin));
  let team = teams.find((candidate) => candidate.name === TEAM_NAME);
  if (!team) {
    // Answers [team, the owner's membership].
    const created = await client.must('POST', '/api/teams', { ...asAdmin, body: { name: TEAM_NAME } });
    team = Array.isArray(created) ? created[0] : created;
    log(`team: created ${team.id}`);
  }
  const teamId = team.id;

  // 3. The apps.
  const ownWebsites = listOf(await client.must('GET', '/api/websites?pageSize=200', asAdmin));
  const teamWebsites = listOf(await client.must('GET', `/api/teams/${teamId}/websites?pageSize=200`, asAdmin));
  const known = [...teamWebsites, ...ownWebsites];
  const ids = {};
  for (const app of APPS) {
    let website = app.id
      ? known.find((candidate) => candidate.id === app.id)
      : known.find((candidate) => candidate.domain === app.domain && candidate.name === app.name);
    if (app.id && !website) {
      const byId = await client.call('GET', `/api/websites/${app.id}`, asAdmin);
      if (byId.ok) website = byId.body;
    }
    if (!website) {
      website = await client.must('POST', '/api/websites', {
        ...asAdmin,
        body: { ...(app.id ? { id: app.id } : {}), name: app.name, domain: app.domain, teamId },
      });
      log(`app ${app.key}: created ${website.id}`);
    } else if (website.teamId !== teamId) {
      await client.must('POST', `/api/websites/${website.id}/transfer`, { ...asAdmin, body: { teamId } });
      log(`app ${app.key}: moved to the team`);
    }
    if (app.id && website.id !== app.id) throw new Error(`app ${app.key} has id ${website.id}, expected ${app.id}`);
    ids[app.key] = website.id;
  }

  // 4. The boards.
  const boards = listOf(await client.must('GET', '/api/boards?pageSize=100', asAdmin));
  for (const board of boardDefinitions(ids)) {
    if (boards.some((existing) => existing.name === board.name)) {
      log(`board ${board.name}: exists, left as is`);
      continue;
    }
    await client.must('POST', '/api/boards', {
      ...asAdmin,
      body: { type: 'mixed', name: board.name, description: board.description, parameters: { rows: board.rows } },
    });
    log(`board ${board.name}: created`);
  }

  // 5. The MCP user and its key.
  if (mcpPassword) {
    if (mcpPassword.length < 12) throw new Error('UMAMI_MCP_PASSWORD must be at least 12 characters');
    const users = listOf(await client.must('GET', '/api/admin/users?pageSize=200', asAdmin));
    let mcpUser = users.find((candidate) => candidate.username === MCP_USERNAME);
    if (!mcpUser) {
      mcpUser = await client.must('POST', '/api/users', {
        ...asAdmin,
        body: { username: MCP_USERNAME, password: mcpPassword, role: 'view-only' },
      });
      log(`user ${MCP_USERNAME}: created (view-only)`);
    } else if (mcpUser.role !== 'view-only') {
      throw new Error(`user ${MCP_USERNAME} exists with role ${mcpUser.role}; expected view-only`);
    }
    const members = listOf(await client.must('GET', `/api/teams/${teamId}/users?pageSize=200`, asAdmin));
    if (!members.some((member) => member.userId === mcpUser.id)) {
      await client.must('POST', `/api/teams/${teamId}/users`, {
        ...asAdmin,
        body: { userId: mcpUser.id, role: 'team-view-only' },
      });
      log(`user ${MCP_USERNAME}: added to the team as view-only`);
    }
    const mcpToken = await client.login(MCP_USERNAME, mcpPassword);
    if (!mcpToken) throw new Error(`login as ${MCP_USERNAME} failed; is UMAMI_MCP_PASSWORD the one it was created with?`);
    const keys = listOf(await client.must('GET', '/api/me/api-keys', { token: mcpToken }));
    if (keys.some((key) => key.name === MCP_KEY_NAME)) {
      log(`api key ${MCP_KEY_NAME}: exists (Umami shows a key once; delete it in the UI to mint a new one)`);
    } else {
      if (!mcpKeyOut) throw new Error('--mcp-key-out <file> is required to mint the MCP key');
      const created = await client.must('POST', '/api/me/api-keys', { token: mcpToken, body: { name: MCP_KEY_NAME } });
      fs.writeFileSync(mcpKeyOut, `${created.key}\n`, { mode: 0o600 });
      log(`api key ${MCP_KEY_NAME}: created, written to ${mcpKeyOut}`);
    }
  }

  return { teamId, websites: ids };
}

if (isEntrypoint(import.meta.url)) {
  const keyFlag = process.argv.indexOf('--mcp-key-out');
  const result = await setup({
    baseUrl: process.env.UMAMI_URL ?? 'http://127.0.0.1:3310',
    adminPassword: process.env.UMAMI_ADMIN_PASSWORD,
    mcpPassword: process.env.UMAMI_MCP_PASSWORD,
    mcpKeyOut: keyFlag > 0 ? process.argv[keyFlag + 1] : undefined,
  });
  console.log(JSON.stringify(result, null, 2));
}
