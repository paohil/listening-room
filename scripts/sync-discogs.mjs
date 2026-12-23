// Reads your whole Discogs collection and writes collection.json for the Listening Room page.
// Needs Node 20 or newer, nothing to install.
//   DISCOGS_USERNAME=... DISCOGS_TOKEN=... node scripts/sync-discogs.mjs _site/collection.json
// If the output file already exists, covers and previews found earlier are reused.
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = process.env.DISCOGS_API || 'https://api.discogs.com';
const APPLE = process.env.ITUNES_API || 'https://itunes.apple.com';
const PAUSE = Number(process.env.SYNC_PAUSE_MS || 1100); // between Discogs pages
const APPLE_PAUSE = Number(process.env.APPLE_PAUSE_MS || 3200); // Apple allows about 20 searches a minute
const MAX_LOOKUPS = 60; // new records looked up at Apple in one run
const AGENT = 'ListeningRoomSync/1.0';
const wait = ms => new Promise(done => setTimeout(done, ms));

// Discogs adds a number to artists that share a name, as in "SZA (2)"
export const cleanName = name => String(name || '').replace(/\s\(\d+\)$/, '').trim();

export function artistName(artists = []) {
  let out = '';
  artists.forEach((artist, i) => {
    out += cleanName(artist.anv || artist.name);
    if (i === artists.length - 1) return;
    const join = String(artist.join || ',').trim();
    out += join === ',' ? ', ' : ` ${join} `;
  });
  return out;
}

// "2x Vinyl, LP, Album, Limited Edition, Clear". Colors live in the free text of each format
export function formatText(formats = []) {
  return formats
    .map(f => {
      const count = Number(f.qty) > 1 ? `${f.qty}x ` : '';
      return [count + (f.name || ''), ...(f.descriptions || []), f.text].filter(Boolean).join(', ');
    })
    .join(' + ');
}

// Discogs genres and styles to the eight genres in the room
const STYLES = {
  rnb: /^(contemporary r&b|neo soul|soul|rnb\/swing|rhythm & blues|funk|disco|new jack swing|quiet storm|smooth soul)$/i,
  jazz: /jazz|bossa ?nova|\bbop\b|swing|big band|^(easy listening|modal|vocal)$/i,
  hiphop: /hip[ -]?hop|\brap\b|trap|boom bap|conscious|gangsta|cloud rap|g-funk|crunk|drill|grime/i,
  indie: /indie|dream pop|shoegaze|slowcore|bedroom|lo-fi|folk|ethereal|post-rock|sadcore|chillwave/i,
  pop: /pop(?! punk| rock)|ballad|dance|electro|house|synth/i,
  rock: /rock|punk|grunge|metal|emo|britpop|new wave|hardcore/i,
};
export function genreOf({ genres = [], styles = [], title = '' }) {
  if (styles.some(s => /holiday|christmas/i.test(s)) || /\b(christmas|xmas|holiday songs?)\b/i.test(title)) return 'holiday';
  if (genres.includes('Stage & Screen') || styles.some(s => /soundtrack|^score$|musical/i.test(s))) return 'soundtrack';
  const points = {};
  const add = (key, n) => (points[key] = (points[key] || 0) + n);
  for (const style of styles) {
    // "RnB/Swing" is R&B, so the first match in the list above decides
    const key = Object.keys(STYLES).filter(k => k !== 'pop').find(k => STYLES[k].test(style) && !(k === 'indie' && /^folk$/i.test(style) && genres.includes('Jazz')));
    if (/^pop rock$/i.test(style)) add('pop', 1.5);
    else if (/indie pop|dream pop|bedroom pop/i.test(style)) add('indie', 2);
    else if (/britpop|pop punk/i.test(style)) add('rock', 2);
    else if (STYLES.pop.test(style) && key !== 'rnb' && key !== 'jazz') add('pop', 1.5);
    else if (key) add(key, key === 'rock' ? 1.5 : 2);
  }
  const MAIN = { Jazz: 'jazz', 'Hip Hop': 'hiphop', 'Funk / Soul': 'rnb', Pop: 'pop', Rock: 'rock', Electronic: 'pop', Blues: 'jazz', Reggae: 'rnb', Latin: 'pop', Classical: 'soundtrack', "Folk, World, & Country": 'indie' };
  genres.forEach(genre => MAIN[genre] && add(MAIN[genre], 1));
  return Object.entries(points).sort((a, b) => b[1] - a[1])[0]?.[0] || 'pop';
}

export function toRecord(release) {
  const info = release.basic_information || {};
  const image = info.cover_image || '';
  return {
    discogs_id: info.id || release.id,
    a: artistName(info.artists),
    t: String(info.title || '').replace(/\s+/g, ' ').trim(),
    format: formatText(info.formats),
    g: genreOf(info),
    ...(info.year ? { year: info.year } : {}),
    ...(/^https:/.test(image) && !/spacer\.gif/.test(image) ? { img: image } : {}),
  };
}

async function discogs(path, token) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(API + path, {
        headers: { 'User-Agent': AGENT, Authorization: `Discogs token=${token}`, Accept: 'application/vnd.discogs.v2.discogs+json' },
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      if (attempt === 4) throw new Error(`Could not reach Discogs (${error.message})`);
      await wait(PAUSE * 5 * attempt);
      continue;
    }
    if (res.ok) {
      // slow down when little of the minute's allowance is left
      const left = res.headers.get('x-discogs-ratelimit-remaining');
      if (left !== null && Number(left) < 3) await wait(PAUSE * 20);
      return res.json();
    }
    if (res.status === 401 || res.status === 403) throw new Error(`Discogs refused the sign-in (${res.status}). Check the DISCOGS_TOKEN secret, and that it belongs to DISCOGS_USERNAME`);
    if (res.status === 404) throw new Error('Discogs has no collection for that name. Check the DISCOGS_USERNAME secret');
    if (attempt === 4) throw new Error(`Discogs answered ${res.status} four times`);
    const asked = Number(res.headers.get('retry-after')) * 1000;
    const pause = asked > 0 ? Math.min(asked, 120000) : PAUSE * (res.status === 429 ? 30 : 5) * attempt;
    console.log(`Discogs answered ${res.status}. Trying again in ${Math.round(pause / 1000)} s`);
    await wait(pause);
  }
}

export async function fetchCollection(user, token) {
  const all = [];
  for (let page = 1, pages = 1; page <= pages; page++) {
    if (page > 1) await wait(PAUSE);
    const data = await discogs(`/users/${encodeURIComponent(user)}/collection/folders/0/releases?per_page=100&page=${page}&sort=added&sort_order=asc`, token);
    pages = data.pagination?.pages || 1;
    all.push(...(data.releases || []));
    console.log(`Page ${page} of ${pages}: ${all.length} records so far`);
    if (page === pages && data.pagination?.items > all.length) throw new Error(`Discogs listed ${data.pagination.items} records but sent ${all.length}`);
  }
  return all;
}

// Apple's cover and 30-second previews for records the page doesn't have built in.
// Doing it here means they also work on iPhone, where Apple's search doesn't answer web pages.
const plain = s => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/^the /, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
const whole = s => plain(String(s || '').replace(/[()[\]]/g, ' ')); // keeps "(Legacy Edition)", so the plain album wins over it
const MATCHING = 2; // raise when the matching below changes, so earlier picks are looked up again
export async function appleLookup(record) {
  const artist = record.a === 'Various' ? '' : record.a;
  const term = encodeURIComponent(`${artist} ${record.t.replace(/\(.*?\)/g, '')}`.trim());
  const res = await fetch(`${APPLE}/search?term=${term}&entity=song&limit=50`, { headers: { 'User-Agent': AGENT }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Apple answered ${res.status}`);
  const title = plain(record.t), who = plain(artist), albums = new Map();
  for (const song of (await res.json()).results || []) {
    const by = plain(song.artistName), album = plain(song.collectionName);
    if (!title || !album || (who && !(by && (by.includes(who) || who.includes(by))))) continue;
    const score = whole(song.collectionName) === whole(record.t) ? 3 : album === title ? 2 : album.startsWith(title) ? 1 : 0;
    if (!score) continue;
    if (!albums.has(song.collectionId)) albums.set(song.collectionId, { score, songs: [] });
    albums.get(song.collectionId).songs.push(song);
  }
  const best = [...albums.values()].sort((x, y) => y.score - x.score || y.songs.length - x.songs.length)[0];
  if (!best) return {};
  const names = new Set();
  const pv = best.songs
    .filter(s => s.previewUrl && s.trackName && !names.has(s.trackName) && names.add(s.trackName))
    .slice(0, 5)
    .map(s => ({ n: s.trackName, u: s.previewUrl, l: s.trackViewUrl || '' }));
  const art = (best.songs[0].artworkUrl100 || '').replace(/\/\d+x\d+(bb)?(-\d+)?\.(jpg|png|webp)$/, '/600x600bb.jpg');
  return { ...(art && { art }), ...(pv.length && { pv }) };
}

const readText = path => readFile(path, 'utf8').catch(() => '');

async function main() {
  const user = (process.env.DISCOGS_USERNAME || '').trim(), token = (process.env.DISCOGS_TOKEN || '').trim();
  if (!user || !token) throw new Error('Add DISCOGS_USERNAME and DISCOGS_TOKEN as repository secrets first');
  const out = process.argv[2] || 'collection.json';

  const seen = new Set();
  const records = (await fetchCollection(user, token)).map(toRecord).filter(r => r.discogs_id && r.a && r.t && !seen.has(r.discogs_id) && seen.add(r.discogs_id));
  if (!records.length) throw new Error('Discogs sent an empty collection, so the last good one is kept');

  // reuse what the last run found, and skip the records built into the page
  let earlier = new Map(), builtIn = new Set();
  try { const last = JSON.parse(await readText(out)); if (last.matching === MATCHING) earlier = new Map(last.records.map(r => [r.discogs_id, r])); } catch {}
  try { builtIn = new Set(Object.values(JSON.parse((await readText('index.html')).match(/id="dids">(.*?)<\/script>/s)[1]))); } catch {}

  let lookups = 0, misses = 0, fresh = 0;
  for (const record of records) {
    if (builtIn.has(record.discogs_id)) { delete record.img; continue; }
    fresh++;
    const old = earlier.get(record.discogs_id);
    if (old?.art || old?.pv) { if (old.art) record.art = old.art; if (old.pv) record.pv = old.pv; continue; }
    if (!builtIn.size || lookups >= MAX_LOOKUPS || misses >= 3) continue;
    if (lookups++) await wait(APPLE_PAUSE);
    try { Object.assign(record, await appleLookup(record)); misses = 0; }
    catch (error) { misses++; console.log(`No Apple cover for ${record.t}: ${error.message}`); }
  }

  await mkdir(dirname(out), { recursive: true });
  await writeFile(`${out}.tmp`, JSON.stringify({ v: 1, matching: MATCHING, updated: new Date().toISOString(), source: 'Data provided by Discogs', records }));
  await rename(`${out}.tmp`, out); // never leaves half a file behind
  console.log(`Saved ${records.length} records, ${fresh} of them new to the page`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.log(`${process.env.GITHUB_ACTIONS ? '::warning title=Discogs sync failed::' : ''}${error.message}`);
    process.exitCode = 1;
  });
}
