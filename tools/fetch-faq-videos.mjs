// Reads the 25 video ids from the FAQ page and writes content/faq-videos.json.
// Titles come from YouTube oEmbed. Descriptions use the Data API only when
// YT_API_KEY is set in the environment. The key is never written to a file.
// Run: node tools/fetch-faq-videos.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const page = JSON.parse(readFileSync(join(ROOT, 'content', 'page', 'faqs.json'), 'utf8'));
const source = page.content?.rendered || '';
const list = source.match(/const videoIDs = \[([\s\S]*?)\];/);
if (!list) {
  console.error('Could not find the videoIDs list in content/page/faqs.json');
  process.exit(1);
}
const ids = [...list[1].matchAll(/"([A-Za-z0-9_-]{11})"/g)].map((m) => m[1]);
if (ids.length !== 25) {
  console.error(`Expected 25 video ids, found ${ids.length}`);
  process.exit(1);
}

async function titleFor(id) {
  const url = 'https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id);
  const res = await fetch(url, { headers: { 'User-Agent': 'DrakeLawFirmSiteBuilder' } });
  if (!res.ok) throw new Error('oEmbed ' + res.status + ' for ' + id);
  const data = await res.json();
  return typeof data.title === 'string' ? data.title : '';
}

async function descriptions(idList, key) {
  const url = 'https://www.googleapis.com/youtube/v3/videos?part=snippet&id=' + idList.join(',') + '&key=' + encodeURIComponent(key);
  const res = await fetch(url, { headers: { 'User-Agent': 'DrakeLawFirmSiteBuilder' } });
  if (!res.ok) throw new Error('YouTube Data API ' + res.status);
  const data = await res.json();
  const byId = new Map();
  for (const item of data.items || []) {
    byId.set(item.id, item.snippet?.description || '');
  }
  return byId;
}

const titles = [];
for (const id of ids) {
  try {
    titles.push(await titleFor(id));
  } catch (err) {
    console.error(err.message);
    titles.push('');
  }
}

const missingTitles = ids.filter((id, i) => !titles[i]);
let byId = new Map();
const key = process.env.YT_API_KEY || '';
if (!key) {
  console.log('No YT_API_KEY set. Descriptions saved as empty strings.');
} else {
  try {
    byId = await descriptions(ids, key);
  } catch (err) {
    console.error(err.message + '. Descriptions saved as empty strings.');
  }
}

const videos = ids.map((id, i) => ({
  id,
  title: titles[i],
  description: byId.get(id) || '',
}));
const missingDescriptions = videos.filter((v) => !v.description).map((v) => v.id);
writeFileSync(join(ROOT, 'content', 'faq-videos.json'), JSON.stringify(videos, null, 2) + '\n');
console.log('Wrote content/faq-videos.json (' + videos.length + ' videos).');
if (missingTitles.length) console.log('No title for: ' + missingTitles.join(', '));
if (missingDescriptions.length) console.log('No description for: ' + missingDescriptions.join(', '));
if (missingTitles.length) process.exit(1);
