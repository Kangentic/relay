// Replays a real day of desktop traffic (plus synthetic kangentic.com and mobile page views)
// against an Umami, to measure the memory fence under load. See analytics/README.md, "The fence".
//
// 1. Export one day of one app from an Umami database, with every install id replaced by a hash
//    (the file never holds a real id, so it can be kept and reused):
//      node replay.mjs export --container <postgres container> --website <id> --day 2026-11-25 --out day.ndjson
// 2. Send it to a throwaway app on the target, squeezing the day into --minutes and sending
//    --copies copies of it at once, each with its own install ids (so 5 copies are 5x the
//    installs, not 5x the events per install):
//      node replay.mjs send --url http://127.0.0.1:3310 --website <replay app id> --file day.ndjson \
//        --minutes 10 --copies 1 [--site <app id> --site-views 400] [--mobile <app id> --mobile-views 300]
// 3. Meanwhile, read the boards the way a person would (every panel, 7 days to a year):
//      UMAMI_ADMIN_PASSWORD=... node replay.mjs dashboard --url http://127.0.0.1:3310 --websites <id>,<id> --minutes 10
//
// Each event goes out the way the desktop app sends it (kangentic src/main/analytics/umami.ts): the
// version as the path and title, the install id as `id`, a Chrome-shaped User-Agent naming the
// OS, and the hourly page views the export already holds. The client address and country ride
// cf-connecting-ip and cf-ipcountry, as Cloudflare would set them, from documentation ranges.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isEntrypoint } from '../../scripts/lib/is-entrypoint.mjs';

const USER_AGENT_BY_OS = {
  'Windows 10': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  'Mac OS': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  Linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
};
const PHONE_USER_AGENTS = [
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
];
const SITE_PATHS = ['/', '/download', '/docs', '/docs/getting-started', '/pricing', '/blog', '/privacy', '/changelog'];
const COUNTRIES = ['US', 'DE', 'GB', 'IN', 'FR', 'CA', 'BR', 'NL', 'PL', 'JP'];

const hashId = (value, salt) => crypto.createHash('sha256').update(`${salt}:${value}`).digest('hex').slice(0, 32);

// A stable documentation-range address per install (TEST-NET-1/2/3, never routed).
function documentationAddress(installId) {
  const digest = crypto.createHash('sha256').update(installId).digest();
  const prefixes = ['192.0.2', '198.51.100', '203.0.113'];
  return `${prefixes[digest[0] % 3]}.${1 + (digest[1] % 254)}`;
}

export function exportDay({ container, website, day, out, user = 'umami', database = 'umami' }) {
  const salt = crypto.randomBytes(16).toString('hex');
  const query = `
    COPY (
      SELECT json_build_object(
        'offset', extract(epoch FROM e.created_at - '${day}'::date)::int,
        'install', s.distinct_id,
        'type', e.event_type,
        'url', e.url_path,
        'title', e.page_title,
        'name', e.event_name,
        'os', s.os,
        'country', s.country,
        'language', s.language,
        'data', (
          SELECT json_object_agg(d.data_key, coalesce(d.string_value, d.number_value::text, d.date_value::text))
          FROM event_data d WHERE d.website_event_id = e.event_id
        )
      )
      FROM website_event e JOIN session s ON s.session_id = e.session_id
      WHERE e.website_id = '${website}'
        AND e.created_at >= '${day}'::date AND e.created_at < '${day}'::date + 1
      ORDER BY e.created_at
    ) TO STDOUT`;
  const raw = execFileSync('docker', ['exec', container, 'psql', '-U', user, '-d', database, '-At', '-c', query], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const lines = raw.split('\n').filter(Boolean).map((line) => {
    const row = JSON.parse(line);
    row.install = row.install ? hashId(row.install, salt) : null;
    return JSON.stringify(row);
  });
  fs.writeFileSync(out, `${lines.join('\n')}\n`);
  return { events: lines.length };
}

function buildSchedule({ rows, website, minutes, copies, site, siteViews, mobile, mobileViews, now }) {
  const windowMilliseconds = minutes * 60_000;
  const daySeconds = 86_400;
  const schedule = [];
  for (let copy = 0; copy < copies; copy += 1) {
    for (const row of rows) {
      const install = row.install ? hashId(row.install, `copy-${copy}`) : null;
      schedule.push({
        at: (row.offset / daySeconds) * windowMilliseconds,
        address: documentationAddress(install ?? `anonymous-${copy}`),
        country: row.country || 'US',
        userAgent: USER_AGENT_BY_OS[row.os] ?? USER_AGENT_BY_OS['Windows 10'],
        payload: {
          website,
          hostname: 'desktop.kangentic.com',
          url: row.url || '/0.70.0',
          title: row.title || `Kangentic ${String(row.url || '/0.70.0').slice(1)}`,
          language: row.language || 'en-US',
          ...(install ? { id: install } : {}),
          ...(row.type === 2 && row.name ? { name: row.name } : {}),
          ...(row.type === 2 && row.data ? { data: row.data } : {}),
          timestamp: Math.floor((now - windowMilliseconds + (row.offset / daySeconds) * windowMilliseconds) / 1000),
        },
      });
    }
  }
  const synthetic = (appId, views, hostname, userAgents, paths) => {
    for (let index = 0; index < views; index += 1) {
      const visitor = crypto.randomBytes(4).toString('hex');
      const at = Math.random() * windowMilliseconds;
      schedule.push({
        at,
        address: documentationAddress(`${hostname}-${visitor}`),
        country: COUNTRIES[index % COUNTRIES.length],
        userAgent: userAgents[index % userAgents.length],
        payload: {
          website: appId,
          hostname,
          url: paths[index % paths.length],
          title: hostname,
          language: 'en-US',
          referrer: index % 3 === 0 ? 'https://www.google.com/' : '',
          timestamp: Math.floor((now - windowMilliseconds + at) / 1000),
        },
      });
    }
  };
  if (site && siteViews) synthetic(site, siteViews, 'kangentic.com', Object.values(USER_AGENT_BY_OS), SITE_PATHS);
  if (mobile && mobileViews) synthetic(mobile, mobileViews, 'mobile.kangentic.com', PHONE_USER_AGENTS, ['/board', '/task', '/settings', '/pair']);
  return schedule.sort((left, right) => left.at - right.at);
}

export async function sendReplay({ url, file, concurrency = 16, log = console.log, ...options }) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const schedule = buildSchedule({ rows, now: Date.now(), ...options });
  const startedAt = Date.now();
  const latencies = [];
  const failures = new Map();
  let next = 0;
  let lastReport = startedAt;

  async function worker() {
    while (next < schedule.length) {
      const item = schedule[next];
      next += 1;
      const wait = startedAt + item.at - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const sentAt = performance.now();
      try {
        const response = await fetch(`${url}/api/send`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': item.userAgent,
            'cf-connecting-ip': item.address,
            'cf-ipcountry': item.country,
          },
          body: JSON.stringify({ type: 'event', payload: item.payload }),
        });
        await response.arrayBuffer();
        if (!response.ok) failures.set(response.status, (failures.get(response.status) ?? 0) + 1);
      } catch (error) {
        const reason = error.cause?.code ?? error.message;
        failures.set(reason, (failures.get(reason) ?? 0) + 1);
      }
      latencies.push(performance.now() - sentAt);
      if (Date.now() - lastReport > 30_000) {
        lastReport = Date.now();
        log(`${Math.round((Date.now() - startedAt) / 1000)} s: ${latencies.length}/${schedule.length} sent`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  latencies.sort((left, right) => left - right);
  const percentile = (fraction) => Math.round(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * fraction))] ?? 0);
  return {
    sent: latencies.length,
    seconds: Math.round((Date.now() - startedAt) / 1000),
    p50Milliseconds: percentile(0.5),
    p99Milliseconds: percentile(0.99),
    maxMilliseconds: Math.round(latencies.at(-1) ?? 0),
    failures: Object.fromEntries(failures),
  };
}

// What a person reading the boards does to the server while the replay runs: every panel's API
// call over 7 days to a year, for each app, in a loop, plus the page routes a browser loads.
export async function dashboardLoad({ url, websites, minutes, adminPassword, log = console.log }) {
  const login = await fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  });
  if (!login.ok) throw new Error(`admin login answered ${login.status}`);
  const { token } = await login.json();
  const headers = { authorization: `Bearer ${token}` };
  const stopAt = Date.now() + minutes * 60_000;
  const days = [7, 30, 90, 365];
  let requests = 0;
  let slowest = 0;
  const failures = new Map();
  while (Date.now() < stopAt) {
    for (const website of websites) {
      for (const span of days) {
        const endAt = Date.now();
        const range = `startAt=${endAt - span * 86_400_000}&endAt=${endAt}`;
        const paths = [
          `/api/websites/${website}/stats?${range}`,
          `/api/websites/${website}/pageviews?${range}&unit=${span > 90 ? 'month' : 'day'}&timezone=UTC`,
          ...['country', 'os', 'event', 'path', 'referrer'].map((type) => `/api/websites/${website}/metrics?${range}&type=${type}&limit=10`),
          `/api/websites/${website}/active`,
          `/api/websites/${website}/sessions?${range}&page=1&pageSize=20`,
          `/api/websites/${website}/retention?${range}&timezone=UTC`,
        ];
        for (const path of paths) {
          const sentAt = performance.now();
          const response = await fetch(`${url}${path}`, { headers }).catch((error) => ({ ok: false, status: error.cause?.code ?? 'error', arrayBuffer: async () => null }));
          await response.arrayBuffer();
          slowest = Math.max(slowest, performance.now() - sentAt);
          requests += 1;
          if (!response.ok) failures.set(response.status, (failures.get(response.status) ?? 0) + 1);
        }
      }
      for (const page of ['/dashboard', `/websites/${website}`, '/boards']) {
        const response = await fetch(`${url}${page}`).catch(() => null);
        await response?.arrayBuffer();
      }
    }
  }
  const result = { requests, slowestMilliseconds: Math.round(slowest), failures: Object.fromEntries(failures) };
  log(`dashboard load: ${JSON.stringify(result)}`);
  return result;
}

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 ? process.argv[index + 1] : fallback;
}

if (isEntrypoint(import.meta.url)) {
  const command = process.argv[2];
  if (command === 'export') {
    console.log(exportDay({ container: flag('container'), website: flag('website'), day: flag('day'), out: flag('out') }));
  } else if (command === 'send') {
    console.log(JSON.stringify(await sendReplay({
      url: flag('url', 'http://127.0.0.1:3310'),
      file: flag('file'),
      website: flag('website'),
      minutes: Number(flag('minutes', '10')),
      copies: Number(flag('copies', '1')),
      site: flag('site'),
      siteViews: Number(flag('site-views', '0')),
      mobile: flag('mobile'),
      mobileViews: Number(flag('mobile-views', '0')),
      concurrency: Number(flag('concurrency', '16')),
    }), null, 2));
  } else if (command === 'dashboard') {
    await dashboardLoad({
      url: flag('url', 'http://127.0.0.1:3310'),
      websites: flag('websites', '').split(',').filter(Boolean),
      minutes: Number(flag('minutes', '10')),
      adminPassword: process.env.UMAMI_ADMIN_PASSWORD,
    });
  } else {
    console.error('usage: replay.mjs export|send|dashboard ... (see the header)');
    process.exit(2);
  }
}
