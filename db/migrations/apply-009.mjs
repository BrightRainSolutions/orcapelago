// Apply + verify migration 009 (sequences, count ranges, nullable location).
//   node db/migrations/apply-009.mjs --yes
//
// Targets whatever DATABASE_URL points at, and prints the host first. Purely
// additive and safe to run twice. Must be applied BEFORE deploying the code
// that selects sequence_id / count_max / count_text, or get-sightings 500s.
//
// Existing sightings get no sequence from this; that is
// scripts/backfill-sequences.mjs, which needs no API calls.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { neon } from '@neondatabase/serverless';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = {};
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !m[0].trim().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const url = process.env.DATABASE_URL || env.DATABASE_URL;
if (!url) {
  console.error('FAIL: DATABASE_URL missing from .env');
  process.exit(1);
}
console.log(`target: ${new URL(url).host}`);
if (!process.argv.includes('--yes')) {
  console.error('');
  console.error('This adds the sequences table and three sightings columns to the database above.');
  console.error('Re-run with --yes if that is the one you mean.');
  process.exit(1);
}
const sql = neon(url);

const ddl = readFileSync(join(root, 'db', 'migrations', '009_sequences.sql'), 'utf8')
  .replace(/--.*$/gm, '');
for (const stmt of ddl.split(';').map((s) => s.trim()).filter(Boolean)) {
  await sql(Object.assign([stmt], { raw: [stmt] }));
}

const cols = await sql`
  select column_name, is_nullable from information_schema.columns
  where table_name = 'sightings'
    and column_name in ('sequence_id', 'count_max', 'count_text', 'location_raw')
  order by column_name`;
const [seq] = await sql`select to_regclass('public.sequences') is not null as ok`;
for (const c of cols) console.log(`  sightings.${c.column_name} nullable=${c.is_nullable}`);
console.log(`  sequences table: ${seq.ok ? 'present' : 'MISSING'}`);
const ok = seq.ok && cols.length === 4 && cols.every((c) => c.is_nullable === 'YES');
console.log(ok ? 'ALL OK' : 'VERIFY FAILED');
process.exit(ok ? 0 : 1);
