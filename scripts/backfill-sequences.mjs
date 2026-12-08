// Group already-ingested sightings into sequences (migration 009). No API calls.
//   node scripts/backfill-sequences.mjs          dry run: report what it would do
//   node scripts/backfill-sequences.mjs --yes    write
//
// Re-runs preprocessing on each newsletter's stored raw_text to recover its
// header-sections, then finds each sighting's section:
//
//   1. excerpt   raw_excerpt appears verbatim (whitespace aside) in exactly one
//                section of that newsletter
//   2. metadata  exactly one section with the sighting's date, species and
//                pod/group
//
// Anything else is left without a sequence and counted. Only sightings with no
// sequence_id yet are touched, and sequences upsert on (newsletter, ordinal),
// so it is safe to run twice.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { neon } from '@neondatabase/serverless';
import { preprocessNewsletter } from '../lib/preprocess.js';
import { assignSection, sequenceRows } from '../lib/sequences.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = {};
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !m[0].trim().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const url = process.env.DATABASE_URL || env.DATABASE_URL;
if (!url) { console.error('FAIL: DATABASE_URL missing'); process.exit(1); }
const write = process.argv.includes('--yes');
console.log(`target: ${new URL(url).host}${write ? '' : '  (dry run — pass --yes to write)'}`);
const sql = neon(url);

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

const newsletters = await sql`select id, title, raw_text from newsletters where status = 'complete' order by pasted_at`;
const totals = { sightings: 0, byExcerpt: 0, byMetadata: 0, none: 0, sequences: 0 };

for (const nl of newsletters) {
  const { sections } = preprocessNewsletter(nl.raw_text);
  const headed = sections.filter((s) => s.header);
  const byOrdinal = new Map(sections.map((s) => [s.ordinal, s]));
  const everything = { sections: sections.map((s) => s.ordinal) };

  const rows = write
    ? await sql`select id, sighting_date::text, species, pod_or_group, raw_excerpt
                from sightings where newsletter_id = ${nl.id} and sequence_id is null`
    : await sql`select id, sighting_date::text, species, pod_or_group, raw_excerpt
                from sightings where newsletter_id = ${nl.id}`;

  const stats = { byExcerpt: 0, byMetadata: 0, none: 0 };
  for (const r of rows) {
    // Excerpt only: no model-claimed header exists for old rows, and "the only
    // section" is meaningless across a whole newsletter.
    let ord = everything.sections.length > 1 ? assignSection({ raw_excerpt: r.raw_excerpt }, everything, byOrdinal) : null;
    if (ord !== null && byOrdinal.get(ord)?.header) {
      stats.byExcerpt++;
    } else {
      const hits = headed.filter((s) =>
        s.date === r.sighting_date && s.species === r.species &&
        norm(s.header.podGroup) === norm(r.pod_or_group));
      ord = hits.length === 1 ? hits[0].ordinal : null;
      if (ord !== null) stats.byMetadata++; else stats.none++;
    }
    r.section_ordinal = ord;
  }

  const seqs = sequenceRows(sections, rows);
  console.log(
    `${(nl.title ?? nl.id).padEnd(32)} ${String(rows.length).padStart(5)} sightings → ` +
    `${seqs.length} sequences  (excerpt ${stats.byExcerpt}, metadata ${stats.byMetadata}, none ${stats.none})`
  );
  totals.sightings += rows.length;
  totals.byExcerpt += stats.byExcerpt;
  totals.byMetadata += stats.byMetadata;
  totals.none += stats.none;
  totals.sequences += seqs.length;
  if (!write) continue;

  const ids = new Map();
  for (const q of seqs) {
    const [row] = await sql`
      insert into sequences (newsletter_id, ordinal, species, header_raw, sighting_date, water_body, pod_or_group, intro)
      values (${nl.id}, ${q.ordinal}, ${q.species}, ${q.header_raw}, ${q.sighting_date}, ${q.water_body}, ${q.pod_or_group}, ${q.intro})
      on conflict (newsletter_id, ordinal) do update set header_raw = excluded.header_raw
      returning id`;
    ids.set(q.ordinal, row.id);
  }
  // One statement per newsletter: pairs of (sighting id, sequence id).
  const pairs = rows.filter((r) => ids.has(r.section_ordinal));
  if (pairs.length) {
    await sql`
      update sightings s set sequence_id = p.seq
      from unnest(${pairs.map((r) => r.id)}::uuid[], ${pairs.map((r) => ids.get(r.section_ordinal))}::uuid[]) as p(id, seq)
      where s.id = p.id`;
  }
}

const pct = (n) => `${((100 * n) / Math.max(totals.sightings, 1)).toFixed(1)}%`;
console.log('');
console.log(`${totals.sightings} sightings: ${pct(totals.byExcerpt)} by excerpt, ${pct(totals.byMetadata)} by metadata, ` +
  `${pct(totals.none)} unmatched → ${totals.sequences} sequences${write ? ' written' : ' (not written)'}`);
