// The four Umami boards as signed off on task #30's canvas (6 Dec 2026), pinned cell by cell, and
// the rules that keep a layout renderable on the pinned Umami (3.5.1), and the command line that
// picks how a run treats them. Needs no Docker: it reads analytics/scripts/setup.mjs only.
// jobs.test.mjs proves the same layouts against a real server.
//
//   node --test analytics/test/boards.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  APPS,
  BOARD_LAYOUTS,
  GOALS,
  boardDefinitions,
  layoutFromParameters,
  parseCommandLine,
  stableId,
} from '../scripts/setup.mjs';

// From Umami 3.5.1: the component types and metric types in
// https://github.com/umami-software/umami/blob/v3.5.1/src/app/(main)/boards/boardComponentRegistry.tsx
// and MAX_COLUMNS in .../boards/[boardId]/boardConstants.ts. Re-check them on an Umami upgrade
// (analytics/README.md, "Upgrade").
const COMPONENT_TYPES = [
  'WebsiteMetricsBar', 'EventsMetricsBar', 'Goal', 'Funnel', 'WebsiteChart', 'UTM', 'RealtimeHeader',
  'RealtimeChart', 'RealtimeActiveUsers', 'RevenueMetricsBar', 'RevenueChart', 'RevenueMetricsTable',
  'MetricsTable', 'WorldMap', 'WeeklyTraffic', 'EventsChart', 'EventProperties', 'TextBlock',
];
const METRIC_TYPES = [
  'path', 'fullPath', 'entry', 'exit', 'title', 'query', 'referrer', 'channel', 'country', 'region',
  'city', 'browser', 'os', 'device', 'language', 'screen', 'utmSource', 'utmMedium', 'utmCampaign',
  'utmContent', 'utmTerm', 'event', 'hostname',
];
const ROW_LIMITS = [5, 10, 20];
const MAX_COLUMNS = 4;

// The signed-off design, one string per panel: component, app, title, then what it reads.
const PINNED = {
  Overview: [
    ['EventsMetricsBar desktop "Active users"'],
    ['WebsiteMetricsBar web "Traffic"'],
    ['EventsMetricsBar mobile "Active users"'],
    ['WebsiteChart desktop "Users per hour"', 'WebsiteChart web "Visitors per hour"', 'WebsiteChart mobile "Users per hour"'],
    ['MetricsTable desktop "Versions" title 10', 'MetricsTable web "Pages" path 10', 'MetricsTable mobile "Screens" title 10'],
    ['EventProperties desktop "Agent sessions started" session_spawn.agent 10', 'MetricsTable web "Clicks" event 10', 'MetricsTable mobile "Actions" event 10'],
  ],
  Desktop: [
    ['EventsMetricsBar desktop "Active users"'],
    ['Goal desktop "Started an agent session"', 'Goal desktop "Finished a task"', 'Goal desktop "Used a feature"', 'Goal desktop "Hit an error"'],
    ['WebsiteChart desktop "Users per hour"'],
    ['MetricsTable desktop "Versions" title 10', 'MetricsTable desktop "Users by OS" os 5', 'MetricsTable desktop "Countries" country 10'],
    ['EventProperties desktop "Agent sessions started" session_spawn.agent 10', 'EventProperties desktop "Models used" session_exit.model 10'],
    ['EventProperties desktop "Features used" feature_used.feature 10', 'EventProperties desktop "Onboarding steps reached" onboarding_milestone.step 10'],
    ['EventProperties desktop "Updates" update_outcome.result 10', 'EventProperties desktop "Errors by source" app_error.source 10'],
    ['EventProperties desktop "Launches by OS and distro" app_launch.osName 10', 'EventProperties desktop "Launches by chip" app_launch.arch 10'],
    ['WeeklyTraffic desktop "When it is used"', 'MetricsTable desktop "Every event" event 20'],
  ],
  Website: [
    ['WebsiteMetricsBar web'],
    ['WebsiteChart web "Visitors per hour"'],
    ['MetricsTable web "Pages" path 10', 'MetricsTable web "Entry pages" entry 10', 'MetricsTable web "Referrers" referrer 10'],
    ['MetricsTable web "Channels" channel 10', 'MetricsTable web "Countries" country 10', 'MetricsTable web "Devices" device 5'],
    ['MetricsTable web "Clicks" event 10', 'EventProperties web "Star button, by placement" star-cta.placement 10'],
    ['WeeklyTraffic web "When people visit"', 'EventProperties web "Downloads by placement" download.placement 10'],
  ],
  Mobile: [
    ['EventsMetricsBar mobile "Active users"'],
    ['Goal mobile "Sent a message"', 'Goal mobile "Answered a prompt"', 'Goal mobile "Created a task"'],
    ['WebsiteChart mobile "Users per hour"'],
    ['MetricsTable mobile "Screens" title 10', 'EventProperties mobile "Versions" app_launch.appVersion 10', 'MetricsTable mobile "Users by OS" os 5'],
    ['EventProperties mobile "Paired to a desktop" app_launch.paired 10', 'EventProperties mobile "Background notifications" app_launch.notifications 10', 'EventProperties mobile "Relay" paired.relay 10'],
    ['MetricsTable mobile "Actions" event 10', 'EventProperties mobile "Prompts answered" prompt_answered.kind 10', 'EventProperties mobile "Attachments" attachment_sent.source 10'],
    ['MetricsTable mobile "Devices" device 5', 'MetricsTable mobile "Countries" country 10'],
  ],
};

function panelSummary(layoutCell) {
  const parts = [layoutCell.type, layoutCell.app];
  if (layoutCell.title) parts.push(JSON.stringify(layoutCell.title));
  const props = layoutCell.props ?? {};
  if (layoutCell.type === 'MetricsTable') parts.push(props.type, String(props.limit));
  if (layoutCell.type === 'EventProperties') parts.push(`${props.eventName}.${props.propertyName}`, String(props.limit));
  return parts.join(' ');
}

const websites = Object.fromEntries(APPS.map((app) => [app.key, app.id]));
const goals = Object.fromEntries(GOALS.map((goal, index) => [goal.name, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`]));
const allCells = BOARD_LAYOUTS.flatMap((layout) => layout.rows.flat().map((layoutCell) => ({ board: layout.name, ...layoutCell })));

test('the four boards are the signed-off layout, panel for panel', () => {
  assert.deepEqual(BOARD_LAYOUTS.map((layout) => layout.name), ['Overview', 'Desktop', 'Website', 'Mobile']);
  const actual = Object.fromEntries(BOARD_LAYOUTS.map((layout) => [layout.name, layout.rows.map((cells) => cells.map(panelSummary))]));
  assert.deepEqual(actual, PINNED);
});

test('every panel is one Umami 3.5.1 can render', () => {
  const appKeys = APPS.map((app) => app.key);
  for (const layoutCell of allCells) {
    const where = `${layoutCell.board}: ${panelSummary(layoutCell)}`;
    assert.ok(COMPONENT_TYPES.includes(layoutCell.type), `${where} is not a 3.5.1 board component`);
    assert.ok(appKeys.includes(layoutCell.app), `${where} names no app`);
    if (layoutCell.type === 'MetricsTable') {
      assert.ok(METRIC_TYPES.includes(layoutCell.props?.type), `${where} has no 3.5.1 metric type`);
    }
    if (layoutCell.type === 'MetricsTable' || layoutCell.type === 'EventProperties') {
      assert.ok(ROW_LIMITS.includes(layoutCell.props?.limit), `${where} shows a row count the editor cannot pick`);
    }
    if (layoutCell.type === 'EventProperties') {
      assert.ok(layoutCell.props?.eventName && layoutCell.props?.propertyName, `${where} needs an event and a property`);
    }
  }
  for (const layout of BOARD_LAYOUTS) {
    for (const [rowIndex, cells] of layout.rows.entries()) {
      assert.ok(cells.length >= 1 && cells.length <= MAX_COLUMNS, `${layout.name} row ${rowIndex + 1} has ${cells.length} columns`);
    }
  }
});

test('every Goal panel points at a saved goal of its own app, and every saved goal is on a board', () => {
  const names = GOALS.map((goal) => goal.name);
  assert.equal(new Set(names).size, names.length, 'goal names must be unique: a Goal panel finds its goal by name');
  const goalPanels = allCells.filter((layoutCell) => layoutCell.type === 'Goal');
  for (const layoutCell of goalPanels) {
    const goal = GOALS.find((candidate) => candidate.name === layoutCell.goal);
    assert.ok(goal, `${layoutCell.board}: no saved goal named ${layoutCell.goal}`);
    assert.equal(goal.app, layoutCell.app, `${layoutCell.board}: goal ${goal.name} belongs to ${goal.app}`);
    assert.equal(layoutCell.title, goal.name, 'a Goal panel is titled with its goal');
  }
  assert.deepEqual(new Set(goalPanels.map((layoutCell) => layoutCell.goal)), new Set(names));
  for (const layoutCell of allCells.filter((candidate) => candidate.type !== 'Goal')) {
    assert.equal(layoutCell.goal, undefined, `${layoutCell.board}: only a Goal panel names a goal`);
  }
});

test('active users lead every board, and the apps never show page-view metrics', () => {
  const leads = Object.fromEntries(BOARD_LAYOUTS.map((layout) => [layout.name, panelSummary(layout.rows[0][0])]));
  assert.deepEqual(leads, {
    Overview: 'EventsMetricsBar desktop "Active users"',
    Desktop: 'EventsMetricsBar desktop "Active users"',
    Website: 'WebsiteMetricsBar web',
    Mobile: 'EventsMetricsBar mobile "Active users"',
  });
  // Views, bounce rate and session length mean nothing for an app that sends one page view per
  // hour while it is open (the BOARD_LAYOUTS comment in setup.mjs).
  for (const layoutCell of allCells.filter((candidate) => candidate.app !== 'web')) {
    assert.notEqual(layoutCell.type, 'WebsiteMetricsBar', `${layoutCell.board}: ${panelSummary(layoutCell)}`);
  }
});

test('boardDefinitions is what Umami stores: stable ids, website entities, goal ids, columns that fill the row', () => {
  const definitions = boardDefinitions({ websites, goals });
  assert.deepEqual(boardDefinitions({ websites, goals }), definitions, 'two calls must give the same board, ids included');
  const ids = [];
  for (const [boardIndex, board] of definitions.entries()) {
    assert.equal(board.name, BOARD_LAYOUTS[boardIndex].name);
    for (const row of board.rows) {
      ids.push(row.id);
      assert.equal(row.size, undefined, 'Umami reads a row size as a share of the whole board');
      const totalSize = row.columns.reduce((sum, column) => sum + column.size, 0);
      assert.ok(Math.abs(totalSize - 100) < 1e-9, `${board.name}: a row's columns sum to ${totalSize}`);
      for (const column of row.columns) {
        ids.push(column.id);
        assert.equal(column.component.entityType, 'website');
        assert.ok(Object.values(websites).includes(column.component.entityId));
        if (column.component.type === 'Goal') {
          assert.ok(Object.values(goals).includes(column.component.props.reportId), `${board.name}: a Goal panel without its goal's id`);
        }
      }
    }
  }
  assert.equal(new Set(ids).size, ids.length, 'every row and column id is unique');
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(stableId('row', 'Desktop', 0), stableId('column', 'Desktop', 0, 0));
});

test('--print-boards reads a stored board back as its layout, even after Umami\'s editor touched it', () => {
  const definitions = boardDefinitions({ websites, goals });
  for (const [boardIndex, board] of definitions.entries()) {
    assert.deepEqual(layoutFromParameters({ rows: board.rows }, { websites, goals }), BOARD_LAYOUTS[boardIndex].rows);
    // The editor stores its row limits as strings, sizes its own rows and columns, and may leave
    // empty props behind; none of that is a change to the layout.
    const touched = {
      rows: board.rows.map((row) => ({
        ...row,
        size: 12.5,
        columns: row.columns.map((column) => {
          const props = column.component.props;
          const touchedProps = props?.limit === undefined ? (props ?? {}) : { ...props, limit: String(props.limit) };
          return { ...column, size: 40, component: { ...column.component, props: touchedProps } };
        }),
      })),
    };
    assert.deepEqual(layoutFromParameters(touched, { websites, goals }), BOARD_LAYOUTS[boardIndex].rows);
  }
});

test('--print-boards shows a goal or app it cannot name by its raw id, and leaves a blank limit blank', () => {
  const deletedGoalId = '00000000-0000-4000-8000-0000000000ff';
  const otherWebsiteId = '00000000-0000-4000-8000-0000000000fe';
  const stored = {
    rows: [{
      columns: [
        { component: { type: 'Goal', entityId: websites.desktop, title: 'Gone', props: { reportId: deletedGoalId } } },
        { component: { type: 'MetricsTable', entityId: otherWebsiteId, props: { type: 'path', limit: '' } } },
      ],
    }],
  };
  assert.deepEqual(layoutFromParameters(stored, { websites, goals }), [[
    { type: 'Goal', app: 'desktop', title: 'Gone', goal: deletedGoalId },
    { type: 'MetricsTable', app: otherWebsiteId, props: { type: 'path', limit: '' } },
  ]]);
});

test('the command line takes only the flags it knows, one mode at a time', () => {
  assert.deepEqual(parseCommandLine([]), { mcpKeyOut: undefined, updateBoards: false, printBoards: false });
  assert.deepEqual(
    parseCommandLine(['--mcp-key-out', 'mcp-key', '--update-boards']),
    { mcpKeyOut: 'mcp-key', updateBoards: true, printBoards: false },
  );
  assert.deepEqual(parseCommandLine(['--print-boards']), { mcpKeyOut: undefined, updateBoards: false, printBoards: true });
  // A flag where the key file belongs would otherwise become the key file's name.
  assert.throws(() => parseCommandLine(['--mcp-key-out', '--update-boards']), { code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' });
  assert.throws(() => parseCommandLine(['--mcp-key-out']), { code: 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' });
  // A misspelled flag would otherwise run as a plain run, which leaves every board as it is.
  assert.throws(() => parseCommandLine(['--update-board']), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
  assert.throws(() => parseCommandLine(['mcp-key']), { code: 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' });
  assert.throws(() => parseCommandLine(['--print-boards', '--update-boards']), /takes no other flag/);
  assert.throws(() => parseCommandLine(['--print-boards', '--mcp-key-out', 'mcp-key']), /takes no other flag/);
});
