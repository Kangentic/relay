// Writes analytics/umami/en-GB.json: Umami's own English text with "website" renamed to "app"
// in every label and app words for the visitor metrics. Umami compiles en-US in and loads every
// other language from /app/public/intl/messages at run time, so the file is mounted as English
// (UK) and admins pick that language once in Settings > Preferences. Keys never change.
//
// Usage (from the repository root, with the image the compose file pins):
//   docker run --rm --entrypoint cat <umami image> /app/public/intl/messages/en-US.json > en-US.json
//   node analytics/scripts/rename-websites.mjs en-US.json analytics/umami/en-GB.json
//
// Ported from the kangentic #1310 design trial, which wrote over en-US.json instead.
import fs from 'node:fs';

const [sourcePath, targetPath] = process.argv.slice(2);
if (!sourcePath || !targetPath) {
  console.error('usage: node rename-websites.mjs <en-US.json> <en-GB.json>');
  process.exit(2);
}

const swapWords = (text) => text
  .replace(/\b[Aa] website/g, (match) => (match[0] === 'A' ? 'An app' : 'an app'))
  .replace(/\bWebsites\b/g, 'Apps')
  .replace(/\bwebsites\b/g, 'apps')
  .replace(/\bWebsite\b/g, 'App')
  .replace(/\bwebsite\b/g, 'app');

const walk = (value) => {
  if (typeof value === 'string') return swapWords(value);
  if (Array.isArray(value)) return value.map(walk);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]));
  }
  return value;
};

const original = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
const renamed = walk(original);

// App words for the metric labels. "Views" stays: on kangentic.com it means page views, and one
// label file serves every app on the server.
const labelOverrides = {
  visitors: 'Users',
  'unique-visitors': 'Unique users',
  visits: 'Sessions',
  'visit-duration': 'Session length',
  'views-per-visit': 'Views per session',
  'per-visitor': 'per user',
};
for (const key of Object.keys(labelOverrides)) {
  if (!(key in renamed.label)) {
    console.error(`label.${key} is not in this Umami version's English text; update the overrides`);
    process.exit(1);
  }
}
Object.assign(renamed.label, labelOverrides);
if (!('active-users' in renamed.message)) {
  console.error('message.active-users is not in this Umami version\'s English text; update the overrides');
  process.exit(1);
}
renamed.message['active-users'] = '{x} current {x, plural, one {user} other {users}}';

fs.writeFileSync(targetPath, JSON.stringify(renamed, null, 2) + '\n');
const before = JSON.stringify(original).match(/website/gi)?.length ?? 0;
const after = JSON.stringify(renamed).match(/website/gi)?.length ?? 0;
console.log(`website mentions: ${before} -> ${after}`);
