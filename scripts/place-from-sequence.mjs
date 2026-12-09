// Place already-ingested unresolved sightings from their sequence (stage 4 of
// lib/geocode.js, run over the database instead of a fresh ingest).
//   node scripts/place-from-sequence.mjs          dry run: what would be sent
//   node scripts/place-from-sequence.mjs --yes    call Opus and write
//
// Needs migration 009 and scripts/backfill-sequences.mjs first. Costs money:
// one Opus call per 25 sightings. Every placement is written with
// geo_method 'sequence' and needs_review true.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { neon } from '@neondatabase/serverless';
import { placeFromSequences, sequencePlacementItems } from '../lib/geocode.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !m[0].trim().startsWith('#') && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const write = process.argv.includes('--yes');
console.log(`target: ${new URL(process.env.DATABASE_URL).host}${write ? '' : '  (dry run — pass --yes to call the API and write)'}`);
const sql = neon(process.env.DATABASE_URL);

// Every member of every sequence that still holds an unresolved sighting:
// the placed ones are the context.
const rows = await sql`
  select s.id, s.sequence_id, s.sighting_time::text, s.location_raw, s.raw_excerpt,
         s.lat, s.lng, s.geo_method, s.needs_review, q.header_raw
  from sightings s join sequences q on q.id = s.sequence_id
  where s.sequence_id in (select sequence_id from sightings
                          where geo_method = 'unresolved' and needs_review and sequence_id is not null)`;

// Unresolved with the flag CLEARED means a reviewer pressed "Cannot be placed".
// That is a decision, not a gap: leave those alone. (The first run of this
// script did not, and re-flagged about six of them on 2026-12-08.)
for (const r of rows) if (r.geo_method === 'unresolved' && !r.needs_review) r.geo_method = 'unplaceable';
const headers = new Map(rows.map((r) => [r.sequence_id, r.header_raw]));
const opts = { keyOf: (s) => s.sequence_id, headerOf: (k) => headers.get(k), sql, log: console.log };

const { items } = sequencePlacementItems(rows, opts.keyOf, opts.headerOf);
console.log(`${items.length} unresolved sightings in ${headers.size} sequences → ${Math.ceil(items.length / 25)} Opus call(s)`);
if (!write) {
  for (const it of items.slice(0, 15)) console.log(`  ${it.time ?? '--:--'}  ${it.report ?? '(no location)'}   [${it.header}]`);
  process.exit(0);
}

const before = new Map(rows.map((r) => [r.id, r.geo_method]));
const res = await placeFromSequences(rows, new Anthropic(), opts);
for (const w of res.warnings) console.log(`WARNING: ${w}`);
let written = 0;
for (const r of rows) {
  if (before.get(r.id) !== 'unresolved' || r.ai_confidence === undefined) continue;
  await sql`
    update sightings set lat = ${r.lat}, lng = ${r.lng}, geo_method = ${r.geo_method},
           needs_review = true, ai_reasoning = ${r.ai_reasoning}, ai_confidence = ${r.ai_confidence}
    where id = ${r.id} and geo_method = 'unresolved'`;
  written++;
}
console.log(`placed ${res.placed} of ${res.tried}, ${res.dropped} rejected by the water check; ` +
  `${written} rows updated (unplaced ones got the model's reasoning only)`);
