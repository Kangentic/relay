// Umami setup, run from a workstation over an SSH port forward before the tunnel exists (or
// against the public URL later). See analytics/README.md, "First stand-up" and "Boards".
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
//   3. The three apps, each at the fixed id its client ships, with its pinned name and domain.
//   4. The saved goals the Goal panels point at, found by name (or, when renamed in Umami, as the
//      one other goal counting the event) or created.
//   5. The four boards (Overview, Desktop, Website, Mobile), owned by the team so every member
//      and the mcp key can read them. A board that exists is left as is.
//   6. A view-only `mcp` user in the team, and one API key for it named "claude-mcp", written
//      to --mcp-key-out (mode 0600) the one time Umami shows it. MCP (/mcp) takes API keys only;
//      a view-only key cannot create, change or delete anything.
// Prints the ids as JSON, then each board's address to bookmark.
//
// BOARD_LAYOUTS below is the source of truth for the boards:
//   --update-boards   also rewrites the four boards (and any goal renamed or counting another
//                     event) to match
//   --print-boards    prints the live boards in BOARD_LAYOUTS form and changes nothing, so a
//                     tweak made in Umami's editor can be copied back here
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { isEntrypoint } from '../../scripts/lib/is-entrypoint.mjs';

// Every app id is shipped by its client, so a rebuild from scratch must recreate the app with the
// same id: the desktop app's constant, kangentic.com's src/utils/analytics.mjs, and
// kangentic-mobile's UMAMI_MOBILE_WEBSITE_ID.
export const DESKTOP_WEBSITE_ID = '7c1d6b0e-3f5a-4e2b-9a61-2d8c4f0b9e37';
export const WEBSITE_WEBSITE_ID = 'dd5df302-eeab-4900-a5c8-740900f9556c';
export const MOBILE_WEBSITE_ID = 'e19c12ef-3990-42d6-b835-98ea37a5fdec';
export const TEAM_NAME = 'Kangentic';
export const MCP_USERNAME = 'mcp';
export const MCP_KEY_NAME = 'claude-mcp';
// The team is already called Kangentic, so each app takes the plain name of what it is. The domain
// is also what Umami's FAVICON_URL template receives (analytics/compose.yml).
export const APPS = [
  { key: 'desktop', id: DESKTOP_WEBSITE_ID, name: 'Desktop', domain: 'desktop.kangentic.com' },
  { key: 'web', id: WEBSITE_WEBSITE_ID, name: 'Website', domain: 'kangentic.com' },
  { key: 'mobile', id: MOBILE_WEBSITE_ID, name: 'Mobile', domain: 'mobile.kangentic.com' },
];

// The saved goals behind the Goal panels: the share of an app's users who sent the event in the
// range. Each is named as its panel; names are unique, because a Goal panel finds its goal by name.
export const GOALS = [
  { app: 'desktop', name: 'Started an agent session', event: 'session_spawn' },
  { app: 'desktop', name: 'Finished a task', event: 'task_complete' },
  { app: 'desktop', name: 'Used a feature', event: 'feature_used' },
  { app: 'desktop', name: 'Hit an error', event: 'app_error' },
  { app: 'mobile', name: 'Sent a message', event: 'message_sent' },
  { app: 'mobile', name: 'Answered a prompt', event: 'prompt_answered' },
  { app: 'mobile', name: 'Created a task', event: 'task_created' },
];

// One board cell: an Umami 3.5.1 board component on one app. `goal` names a GOALS entry.
const cell = (type, app, title, extra = {}) => ({ type, app, ...(title ? { title } : {}), ...extra });
const withDescription = (description) => (description ? { description } : {});
const activeUsers = (app) => cell('EventsMetricsBar', app, 'Active users');
const chart = (app, title) => cell('WebsiteChart', app, title);
const goalPanel = (app, name) => cell('Goal', app, name, { goal: name });
const table = (app, title, metricType, limit, description) =>
  cell('MetricsTable', app, title, { ...withDescription(description), props: { type: metricType, limit } });
const property = (app, title, eventName, propertyName, description) =>
  cell('EventProperties', app, title, { ...withDescription(description), props: { eventName, propertyName, limit: 10 } });
const weekly = (app, title, description) => cell('WeeklyTraffic', app, title, withDescription(description));

// The four boards, as signed off on the task #30 canvas (6 Dec 2026). Active users lead every
// board. The apps use the event metrics bar (users, sessions, events, unique events): views and
// bounce rate mean nothing for an app that sends one page view per hour while it is open. The site
// keeps the full page-view bar.
export const BOARD_LAYOUTS = [
  {
    name: 'Overview',
    description: 'Active users first, across Desktop, Website and Mobile.',
    rows: [
      [activeUsers('desktop')],
      [cell('WebsiteMetricsBar', 'web', 'Traffic')],
      [activeUsers('mobile')],
      [chart('desktop', 'Users per hour'), chart('web', 'Visitors per hour'), chart('mobile', 'Users per hour')],
      [table('desktop', 'Versions', 'title', 10), table('web', 'Pages', 'path', 10), table('mobile', 'Screens', 'title', 10)],
      [
        property('desktop', 'Agent sessions started', 'session_spawn', 'agent'),
        table('web', 'Clicks', 'event', 10),
        table('mobile', 'Actions', 'event', 10),
      ],
    ],
  },
  {
    name: 'Desktop',
    description: 'Who runs the app, on which version and OS, and what they do in it.',
    rows: [
      [activeUsers('desktop')],
      [
        goalPanel('desktop', 'Started an agent session'),
        goalPanel('desktop', 'Finished a task'),
        goalPanel('desktop', 'Used a feature'),
        goalPanel('desktop', 'Hit an error'),
      ],
      [chart('desktop', 'Users per hour')],
      [
        table('desktop', 'Versions', 'title', 10, 'Users on each release.'),
        table('desktop', 'Users by OS', 'os', 5, 'What the app reports to Umami as its system.'),
        table('desktop', 'Countries', 'country', 10, 'From Cloudflare, by user.'),
      ],
      [
        property('desktop', 'Agent sessions started', 'session_spawn', 'agent', 'By agent. Counts runs, not users: one busy install can top the list for a day.'),
        property('desktop', 'Models used', 'session_exit', 'model', 'Sessions ended, by model. Runs again, so the order swings day to day.'),
      ],
      [
        property('desktop', 'Features used', 'feature_used', 'feature', 'Uses of each feature.'),
        property('desktop', 'Onboarding steps reached', 'onboarding_milestone', 'step', 'New installs reaching each first. A handful a day; widen to 30 days to read it as a funnel.'),
      ],
      [
        property('desktop', 'Updates', 'update_outcome', 'result', 'Each update an install applied, or rolled back.'),
        property('desktop', 'Errors by source', 'app_error', 'source', 'Reported errors, by where they came from.'),
      ],
      [
        property('desktop', 'Launches by OS and distro', 'app_launch', 'osName', 'Counts launches, not users: a Mac app rarely quits, so it launches less often.'),
        property('desktop', 'Launches by chip', 'app_launch', 'arch', 'Counts launches.'),
      ],
      [
        weekly('desktop', 'When it is used', 'Users by weekday and hour, in your timezone. At 24 hours it fills one or two rows; widen to 7 days or more to read it.'),
        table('desktop', 'Every event', 'event', 20, 'Counts, the full list for anything the panels above leave out.'),
      ],
    ],
  },
  {
    name: 'Website',
    description: 'kangentic.com: who arrives, from where, what they read and what they click.',
    rows: [
      [cell('WebsiteMetricsBar', 'web')],
      [chart('web', 'Visitors per hour')],
      [
        table('web', 'Pages', 'path', 10, 'Most read.'),
        table('web', 'Entry pages', 'entry', 10, 'Where a visit starts.'),
        table('web', 'Referrers', 'referrer', 10, 'Sites that sent visitors.'),
      ],
      [
        table('web', 'Channels', 'channel', 10, 'How they found the site.'),
        table('web', 'Countries', 'country', 10, 'From Cloudflare, by visitor.'),
        table('web', 'Devices', 'device', 5, 'A phone visitor cannot install desktop on the spot.'),
      ],
      [
        table('web', 'Clicks', 'event', 10, 'Every tracked button and link.'),
        property('web', 'Star button, by placement', 'star-cta', 'placement', 'Where on the site people star the repo.'),
      ],
      [
        weekly('web', 'When people visit', 'Visitors by weekday and hour, in your timezone. At 24 hours it fills one or two rows; widen to 7 days or more to read it.'),
        // kangentic.com's `download` event (its task #181): placement is hero, compare or installation.
        property('web', 'Downloads by placement', 'download', 'placement', 'Where people start an install: the home page, a compare page, or the installation guide.'),
      ],
    ],
  },
  {
    name: 'Mobile',
    description: 'Who pairs a phone, which screens they use, and what they do from it.',
    rows: [
      [activeUsers('mobile')],
      [goalPanel('mobile', 'Sent a message'), goalPanel('mobile', 'Answered a prompt'), goalPanel('mobile', 'Created a task')],
      [chart('mobile', 'Users per hour')],
      [
        table('mobile', 'Screens', 'title', 10, 'Users on each screen, and lens on a session.'),
        property('mobile', 'Versions', 'app_launch', 'appVersion', 'Launches on each release, sent bare.'),
        table('mobile', 'Users by OS', 'os', 5, 'iPhone and iPad read as iOS.'),
      ],
      [
        property('mobile', 'Paired to a desktop', 'app_launch', 'paired', 'At launch: is this phone paired.'),
        property('mobile', 'Background notifications', 'app_launch', 'notifications', 'At launch: how the phone hears from the desktop.'),
        property('mobile', 'Relay', 'paired', 'relay', 'At pairing: our relay or a self-hosted one.'),
      ],
      [
        table('mobile', 'Actions', 'event', 10, 'Everything a phone does, counted.'),
        property('mobile', 'Prompts answered', 'prompt_answered', 'kind', 'Agent prompts answered from the phone.'),
        property('mobile', 'Attachments', 'attachment_sent', 'source', 'Where an attachment came from.'),
      ],
      [
        table('mobile', 'Devices', 'device', 5, 'Phone or tablet, from the screen size.'),
        table('mobile', 'Countries', 'country', 10, 'From Cloudflare, by user.'),
      ],
    ],
  },
];

// A UUID-shaped id derived from its parts, so the same layout always produces the same ids: a
// rerun of --update-boards with nothing changed writes identical JSON, and the layout can be pinned.
export function stableId(...parts) {
  const hex = crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function componentFor(boardName, layoutCell, { websites, goals }) {
  const entityId = websites[layoutCell.app];
  if (!entityId) throw new Error(`board ${boardName}: no app "${layoutCell.app}"`);
  let props = layoutCell.props;
  if (layoutCell.goal !== undefined) {
    const reportId = goals[layoutCell.goal];
    if (!reportId) throw new Error(`board ${boardName}: no saved goal named "${layoutCell.goal}"`);
    props = { ...props, reportId };
  }
  return {
    type: layoutCell.type,
    title: layoutCell.title ?? '',
    entityId,
    entityType: 'website',
    description: layoutCell.description ?? '',
    ...(props ? { props } : {}),
  };
}

// BOARD_LAYOUTS as Umami stores a board: `websites` maps an app key to its id, `goals` a goal's
// name to its saved goal's id. A column's size is its percentage of the row. Rows carry no size:
// the view sizes a row to its content, and Umami's editor reads a row size as a percentage of the
// whole board and spaces rows evenly when there is none.
export function boardDefinitions({ websites, goals }) {
  return BOARD_LAYOUTS.map((layout) => ({
    name: layout.name,
    description: layout.description,
    rows: layout.rows.map((cells, rowIndex) => ({
      id: stableId('row', layout.name, rowIndex),
      columns: cells.map((layoutCell, columnIndex) => ({
        id: stableId('column', layout.name, rowIndex, columnIndex),
        size: 100 / cells.length,
        component: componentFor(layout.name, layoutCell, { websites, goals }),
      })),
    })),
  }));
}

// Umami's editor stores a table's row limit as a string ('10'). A numeric string reads as its
// number; anything else, the empty string included (which Number() would make 0), stays as it is.
function numericLimit(limit) {
  const isNumericString = typeof limit === 'string' && limit !== '' && !Number.isNaN(Number(limit));
  return isNumericString ? Number(limit) : limit;
}

// The inverse of boardDefinitions for one board's stored parameters: ids back to app keys and goal
// names. It drops what the layout never states (ids, sizes, entityType, empty strings) and reads
// the editor's string row limits ('10') as numbers, so a board touched in Umami reads back equal.
export function layoutFromParameters(parameters, { websites, goals }) {
  const appByWebsiteId = Object.fromEntries(Object.entries(websites).map(([key, id]) => [id, key]));
  const goalNameById = Object.fromEntries(Object.entries(goals).map(([name, id]) => [id, name]));
  return (parameters?.rows ?? []).map((row) => (row.columns ?? [])
    .filter((column) => column.component)
    .map((column) => {
      const { type, title, description, entityId, websiteId, props } = column.component;
      const websiteKey = entityId ?? websiteId;
      const layoutCell = { type, app: appByWebsiteId[websiteKey] ?? websiteKey };
      if (title) layoutCell.title = title;
      if (description) layoutCell.description = description;
      const remainingProps = { ...(props ?? {}) };
      if (type === 'Goal' && 'reportId' in remainingProps) {
        layoutCell.goal = goalNameById[remainingProps.reportId] ?? remainingProps.reportId;
        delete remainingProps.reportId;
      }
      if ('limit' in remainingProps) remainingProps.limit = numericLimit(remainingProps.limit);
      if (Object.keys(remainingProps).length > 0) layoutCell.props = remainingProps;
      return layoutCell;
    }));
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

// Shared by setup() and printBoards(), so the two read the server the same way.
async function findTeam(client, asAdmin) {
  return listOf(await client.must('GET', '/api/teams?pageSize=100', asAdmin))
    .find((candidate) => candidate.name === TEAM_NAME);
}
async function listGoals(client, asAdmin, websiteId) {
  return listOf(await client.must('GET', `/api/websites/${websiteId}/goals?pageSize=100`, asAdmin));
}

async function convergeGoals({ client, asAdmin, websites, updateBoards, log }) {
  const goalIds = {};
  const layoutGoalNames = new Set(GOALS.map((goal) => goal.name));
  for (const app of APPS) {
    const wanted = GOALS.filter((goal) => goal.app === app.key);
    if (wanted.length === 0) continue;
    const websiteId = websites[app.key];
    const saved = await listGoals(client, asAdmin, websiteId);
    for (const goal of wanted) {
      const parameters = { type: 'event', value: goal.event };
      const countsEvent = (candidate) => candidate.parameters?.type === parameters.type && candidate.parameters?.value === parameters.value;
      let existing = saved.find((candidate) => candidate.name === goal.name);
      if (!existing) {
        // A goal renamed in Umami is no longer found by name, and creating one would leave two
        // goals counting the same event. Adopt the one goal of this app that counts it, unless
        // another layout goal owns that name or this run already took it. Two or more such goals
        // are ambiguous, so a new one is created.
        const claimedIds = new Set(Object.values(goalIds));
        const sameEvent = saved.filter((candidate) => countsEvent(candidate)
          && !layoutGoalNames.has(candidate.name)
          && !claimedIds.has(candidate.id));
        if (sameEvent.length === 1) existing = sameEvent[0];
      }
      if (!existing) {
        existing = await client.must('POST', `/api/websites/${websiteId}/goals`, {
          ...asAdmin,
          body: { name: goal.name, parameters },
        });
        log(`goal ${goal.name}: created`);
      } else if (existing.name !== goal.name) {
        if (updateBoards) {
          await client.must('POST', `/api/websites/${websiteId}/goals/${existing.id}`, {
            ...asAdmin,
            body: { name: goal.name, parameters },
          });
          log(`goal ${goal.name}: renamed back from "${existing.name}"`);
        } else {
          log(`goal ${goal.name}: found as "${existing.name}", the one goal counting ${goal.event}; left as named (--update-boards renames it back)`);
        }
      } else if (!countsEvent(existing)) {
        if (updateBoards) {
          await client.must('POST', `/api/websites/${websiteId}/goals/${existing.id}`, {
            ...asAdmin,
            body: { name: goal.name, parameters },
          });
          log(`goal ${goal.name}: updated to event ${goal.event}`);
        } else {
          log(`goal ${goal.name}: counts ${JSON.stringify(existing.parameters)}, not event ${goal.event}; left as is (--update-boards rewrites it)`);
        }
      }
      goalIds[goal.name] = existing.id;
    }
  }
  return goalIds;
}

export async function setup({ baseUrl, adminPassword, mcpPassword, mcpKeyOut, updateBoards = false, log = console.log }) {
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
  let team = await findTeam(client, asAdmin);
  if (!team) {
    // Answers [team, the owner's membership].
    const created = await client.must('POST', '/api/teams', { ...asAdmin, body: { name: TEAM_NAME } });
    team = Array.isArray(created) ? created[0] : created;
    log(`team: created ${team.id}`);
  }
  const teamId = team.id;

  // 3. The apps, found by their pinned id only: a lookup by name would create a second app the
  // moment a name changed.
  const ownWebsites = listOf(await client.must('GET', '/api/websites?pageSize=200', asAdmin));
  const teamWebsites = listOf(await client.must('GET', `/api/teams/${teamId}/websites?pageSize=200`, asAdmin));
  const known = [...teamWebsites, ...ownWebsites];
  const websites = {};
  for (const app of APPS) {
    let website = known.find((candidate) => candidate.id === app.id);
    if (!website) {
      // Answers 200 with a null body for an id that does not exist.
      const byId = await client.call('GET', `/api/websites/${app.id}`, asAdmin);
      if (byId.ok && byId.body) website = byId.body;
    }
    if (!website) {
      website = await client.must('POST', '/api/websites', {
        ...asAdmin,
        body: { id: app.id, name: app.name, domain: app.domain, teamId },
      });
      log(`app ${app.key}: created ${website.id}`);
    } else {
      if (website.teamId !== teamId) {
        await client.must('POST', `/api/websites/${website.id}/transfer`, { ...asAdmin, body: { teamId } });
        log(`app ${app.key}: moved to the team`);
      }
      if (website.name !== app.name || website.domain !== app.domain) {
        await client.must('POST', `/api/websites/${website.id}`, {
          ...asAdmin,
          body: { name: app.name, domain: app.domain },
        });
        log(`app ${app.key}: renamed from ${website.name} (${website.domain}) to ${app.name} (${app.domain})`);
      }
    }
    if (website.id !== app.id) throw new Error(`app ${app.key} has id ${website.id}, expected ${app.id}`);
    websites[app.key] = website.id;
  }

  // 4. The saved goals.
  const goals = await convergeGoals({ client, asAdmin, websites, updateBoards, log });

  // 5. The boards, owned by the team. Team boards are listed under the team, not /api/boards.
  const teamBoards = listOf(await client.must('GET', `/api/teams/${teamId}/boards?pageSize=100`, asAdmin));
  const boards = {};
  for (const board of boardDefinitions({ websites, goals })) {
    const parameters = { rows: board.rows };
    const existing = teamBoards.find((candidate) => candidate.name === board.name);
    if (!existing) {
      const created = await client.must('POST', '/api/boards', {
        ...asAdmin,
        body: { type: 'mixed', name: board.name, description: board.description, teamId, parameters },
      });
      boards[board.name] = created.id;
      log(`board ${board.name}: created`);
      continue;
    }
    boards[board.name] = existing.id;
    const matches = existing.description === board.description && isDeepStrictEqual(existing.parameters, parameters);
    if (matches) {
      log(`board ${board.name}: matches the layout`);
    } else if (updateBoards) {
      await client.must('POST', `/api/boards/${existing.id}`, {
        ...asAdmin,
        body: { type: 'mixed', name: board.name, description: board.description, parameters },
      });
      log(`board ${board.name}: updated to the layout`);
    } else {
      log(`board ${board.name}: differs from the layout, left as is (--update-boards rewrites it, --print-boards shows it)`);
    }
  }

  // 6. The MCP user and its key.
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

  return { teamId, websites, goals, boards };
}

// Reads the team's boards back in BOARD_LAYOUTS form, the four layouts first. Changes nothing.
export async function printBoards({ baseUrl, adminPassword }) {
  if (!adminPassword) throw new Error('UMAMI_ADMIN_PASSWORD must be set');
  const client = createClient(baseUrl);
  const adminToken = await client.login('admin', adminPassword);
  if (!adminToken) throw new Error('admin login failed');
  const asAdmin = { token: adminToken };
  const team = await findTeam(client, asAdmin);
  if (!team) throw new Error(`no team named ${TEAM_NAME}`);
  const websites = Object.fromEntries(APPS.map((app) => [app.key, app.id]));
  const goals = {};
  for (const app of APPS) {
    for (const goal of await listGoals(client, asAdmin, app.id)) goals[goal.name] = goal.id;
  }
  const boards = listOf(await client.must('GET', `/api/teams/${team.id}/boards?pageSize=100`, asAdmin));
  const layoutOrder = (name) => {
    const index = BOARD_LAYOUTS.findIndex((layout) => layout.name === name);
    return index === -1 ? BOARD_LAYOUTS.length : index;
  };
  return boards
    .slice()
    .sort((first, second) => layoutOrder(first.name) - layoutOrder(second.name) || first.name.localeCompare(second.name))
    .map((board) => ({
      name: board.name,
      description: board.description,
      rows: layoutFromParameters(board.parameters, { websites, goals }),
    }));
}

// The command line. An unknown or misspelled flag, a flag where the key file belongs, or two modes
// at once stops the run before it reaches the server, rather than running as a plain run or
// writing the key to a file named after a flag.
export function parseCommandLine(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      'mcp-key-out': { type: 'string' },
      'update-boards': { type: 'boolean' },
      'print-boards': { type: 'boolean' },
    },
  });
  const commandLine = {
    mcpKeyOut: values['mcp-key-out'],
    updateBoards: values['update-boards'] === true,
    printBoards: values['print-boards'] === true,
  };
  if (commandLine.printBoards && (commandLine.updateBoards || commandLine.mcpKeyOut !== undefined)) {
    throw new Error('--print-boards changes nothing, so it takes no other flag');
  }
  return commandLine;
}

if (isEntrypoint(import.meta.url)) {
  const commandLine = parseCommandLine(process.argv.slice(2));
  const baseUrl = process.env.UMAMI_URL ?? 'http://127.0.0.1:3310';
  if (commandLine.printBoards) {
    const layouts = await printBoards({ baseUrl, adminPassword: process.env.UMAMI_ADMIN_PASSWORD });
    console.log(JSON.stringify(layouts, null, 2));
  } else {
    const result = await setup({
      baseUrl,
      adminPassword: process.env.UMAMI_ADMIN_PASSWORD,
      mcpPassword: process.env.UMAMI_MCP_PASSWORD,
      mcpKeyOut: commandLine.mcpKeyOut,
      updateBoards: commandLine.updateBoards,
    });
    console.log(JSON.stringify(result, null, 2));
    // Team boards open in the team's context; bookmark these.
    for (const [name, boardId] of Object.entries(result.boards)) {
      console.log(`${name}: ${baseUrl}/teams/${result.teamId}/boards/${boardId}`);
    }
  }
}
