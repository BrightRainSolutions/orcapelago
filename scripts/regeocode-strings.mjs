// Re-run the first-pass geocoder over rows that never got a fair attempt at it,
// and keep the answer where it beats what is stored.
//   node scripts/regeocode-strings.mjs <newsletter-id-prefix>          dry run
//   node scripts/regeocode-strings.mjs <newsletter-id-prefix> --yes    call Opus and write
//
// Why this exists: on 2026-12-04 two geocoding batches were declined by a
// safety classifier (category reasoning_extraction, no fallback route), so 152
// ordinary location strings — "Admirals Cove, Whidbey", "Clinton ferry lanes" —
// never reached the geocoder. Stage 4 placed those rows from their neighbours
// instead, which is a weaker answer than the string's own text deserves, and
// put every one of them in the review queue.
//
// Only touches rows a person has not already dealt with (geo_method 'sequence'
// and still flagged). A row the geocoder declines again keeps its sequence
// placement: this can improve a row, never strand one.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { getSql } from '../lib/db.js';
import { geocodeSightings } from '../lib/geocode.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !m[0].trim().startsWith('#')) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
}

const args = process.argv.slice(2);
const write = args.includes('--yes');
const prefix = args.find((a) => !a.startsWith('--'));
if (!prefix) {
  console.error('usage: node scripts/regeocode-strings.mjs <newsletter-id-prefix> [--yes]');
  process.exit(1);
}

console.log(`target: ${new URL(process.env.DATABASE_URL).host}${write ? '' : '  (dry run — pass --yes to call the API and write)'}`);
const sql = getSql();

const [nl] = await sql`
  select id, title from newsletters where id::text like ${prefix + '%'}`;
if (!nl) { console.error(`FAIL: no newsletter matching ${prefix}`); process.exit(1); }
console.log(`newsletter: ${nl.title}`);

const rows = await sql`
  select id, location_raw, raw_excerpt, sighting_date::text, species, lat, lng
  from sightings
  where newsletter_id = ${nl.id} and geo_method = 'sequence'
    and needs_review = true and location_raw is not null
  order by location_raw`;

const strings = new Set(rows.map((r) => r.location_raw));
console.log(`${rows.length} rows, ${strings.size} distinct strings → ~${Math.ceil(strings.size / 60)} Opus call(s)`);
if (!write) {
  for (const s of [...strings].slice(0, 20)) console.log(`  ${s}`);
  if (strings.size > 20) console.log(`  … and ${strings.size - 20} more`);
  process.exit(0);
}

// geocodeSightings wants plain sighting objects and resolves them in place.
// Feeding it the stored rows, with no gps, runs the whole chain: gazetteer,
// GNIS, the AI batches (with the split retry), the water-check retry and the
// review gate — the same path a fresh ingest takes.
const items = rows.map((r) => ({
  id: r.id,
  location_raw: r.location_raw,
  raw_excerpt: r.raw_excerpt,
  sighting_date: r.sighting_date,
  species: r.species,
  gps: null
}));

const t0 = Date.now();
const { warnings } = await geocodeSightings(items, sql, new Anthropic(), (m) => console.log(`  ${m}`));
for (const w of warnings) console.log(`WARNING: ${w}`);

let improved = 0;
let kept = 0;
for (const s of items) {
  // Still nothing from the geocoder: leave the sequence placement alone.
  if (s.geo_method === 'unresolved' || s.lat == null) { kept++; continue; }
  await sql`
    update sightings
       set lat = ${s.lat}, lng = ${s.lng}, geo_method = ${s.geo_method},
           gazetteer_id = ${s.gazetteer_id ?? null}, landmark_id = ${s.landmark_id ?? null},
           needs_review = ${s.needs_review},
           ai_reasoning = ${s.ai_reasoning ?? null}, ai_confidence = ${s.ai_confidence ?? null}
     where id = ${s.id} and geo_method = 'sequence' and needs_review = true`;
  improved++;
}

console.log(`\nfinished in ${Math.round((Date.now() - t0) / 1000)}s`);
console.log(`${improved} rows re-placed from their own text, ${kept} kept their sequence placement`);

const [after] = await sql`
  select count(*) filter (where needs_review)::int as review, count(*)::int as n
  from sightings where newsletter_id = ${nl.id}`;
console.log(`newsletter now ${after.n} sightings, ${after.review} in the review queue`);
