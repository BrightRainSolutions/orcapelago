// Run a real ingest locally by invoking the background function handler
// directly — same code path as production (auth check, preprocess, extract,
// geocode, persist), useful for backfilling newsletters without the UI.
//   node scripts/run-ingest.mjs docs/sightings-newsletters/2026-07-15-whale-sighting-report.txt
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
  if (m && !m[0].trim().startsWith('#')) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
}

const args = process.argv.slice(2);
const force = args.includes('--force');
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('usage: node scripts/run-ingest.mjs <newsletter.txt> [--force]');
  process.exit(1);
}
const text = readFileSync(resolve(root, file), 'utf8');

// Say which database this is about to write to, before anything expensive
// happens. The dev/prod switch is a hand-edit of DATABASE_URL in .env, so the
// only thing standing between a rehearsal and a real content publish is
// remembering which one is currently pasted in there. An ingest costs several
// dollars and several hundred rows; it should never be ambiguous where they
// are going.
if (!process.env.DATABASE_URL) {
  console.error('FAIL: DATABASE_URL missing from .env');
  process.exit(1);
}
console.log(`writing to: ${new URL(process.env.DATABASE_URL).host}`);

// Duplicate guard. Every invocation mints a fresh UUID, so nothing downstream
// notices that this newsletter is already in the database — a stray re-run, or
// a second launch while the first is still going, silently creates another
// newsletter row and several hundred duplicate sightings (and burns another
// ~200K output tokens). That happened on 2026-08-17: three concurrent ingests
// of the July 29 issue.
//
// Gate on the publication date, which is the newsletter's identity. Blocking
// on 'processing' as well as 'complete' is what catches the concurrent case.
// Preprocessing is pure and instant, so this costs nothing before committing
// to ~20 minutes of API calls.
const { preprocessNewsletter } = await import('../lib/preprocess.js');
const { title: parsedTitle, newsletterDate } = preprocessNewsletter(text);
if (!newsletterDate) {
  console.error('FAIL: no publication date in the first 10 lines.');
  console.error('Run `node scripts/dry-run.mjs <file>` for details.');
  process.exit(1);
}
const derivedTitle = `${parsedTitle} WS Report`;

const { getSql } = await import('../lib/db.js');
const sql = getSql();
const existing = await sql`
  select left(id::text, 8) as id, status, sighting_count, pasted_at
  from newsletters
  where title = ${derivedTitle} and status in ('complete', 'processing')
  order by pasted_at`;

if (existing.length && !force) {
  console.error(`\nFAIL: "${derivedTitle}" is already in the database:`);
  console.table(existing);
  console.error('Ingesting again would duplicate the newsletter and all its sightings.');
  console.error('Delete the existing row first, or pass --force if you mean it.\n');
  process.exit(1);
}
if (existing.length) {
  console.warn(`WARNING: --force given — duplicating "${derivedTitle}" (${existing.length} existing row(s))`);
}

const id = randomUUID();
console.log(`ingesting ${file} (${derivedTitle}) as newsletter ${id}...`);

const { ingestNewsletter } = await import('../lib/ingest.js');
const { default: Anthropic } = await import('@anthropic-ai/sdk');
const { mkdirSync, writeFileSync } = await import('node:fs');

/**
 * Every model call, written to disk as it happens.
 *
 * db/ingest-runs/<id>/NN-<stage>-request.json  what was sent: model, system
 *                                               prompt, the batch, the anchors
 * db/ingest-runs/<id>/NN-<stage>-response.json what came back, usage included
 *
 * The Console shows tokens and latency per request but never the body, and
 * the body is where the process is judged: which anchors a string was handed,
 * what the model wrote in `reasoning`, where a placement went wrong. Opening
 * any pair and reading it is the spot check. Gitignored.
 *
 * The same wrapper tallies spend, so the run reports a real total instead of
 * an estimate.
 */
const runDir = join(root, 'db', 'ingest-runs', id.slice(0, 8));
mkdirSync(runDir, { recursive: true });
const real = new Anthropic();
// Per million tokens, per stage. The two stages run different models (see
// MODEL and GEOCODING_MODEL in lib/prompts.js), and the old tally priced every
// token at Sonnet's $3/$15 — so the November 17 run reported $3.856 for a bill
// that was really $4.335. Under-reporting spend is the one direction a number
// shown to the person paying must never be wrong in.
const PRICES = {
  extract: { in: 3, out: 15 },   // claude-sonnet-4-6
  geocode: { in: 4, out: 20 }    // claude-opus-5-5
};
let calls = 0;
const spend = {
  extract: { in: 0, out: 0, calls: 0 },
  geocode: { in: 0, out: 0, calls: 0 }
};
const stageOf = (p) =>
  /marine geography/i.test(String(p.system ?? '')) ? 'geocode' : 'extract';
function record(params) {
  const n = String(++calls).padStart(2, '0');
  const stage = stageOf(params);
  writeFileSync(join(runDir, `${n}-${stage}-request.json`), JSON.stringify(params, null, 2));
  const t = Date.now();
  return (msg) => {
    writeFileSync(join(runDir, `${n}-${stage}-response.json`),
      JSON.stringify({ ...msg, _elapsed_s: Math.round((Date.now() - t) / 1000) }, null, 2));
    spend[stage].in += msg.usage.input_tokens;
    spend[stage].out += msg.usage.output_tokens;
    spend[stage].calls++;
    return msg;
  };
}

/**
 * Pass-through proxy, not a hand-written stand-in.
 *
 * The first version of this implemented `messages.create` only, and extraction
 * uses `messages.stream(...).finalMessage()` — streaming is mandatory at
 * max_tokens 32000. Every chunk failed instantly with "stream is not a
 * function". A Proxy forwards anything not explicitly wrapped, so the next
 * method the pipeline reaches for cannot be silently missing.
 */
const wrapMessages = (target) => new Proxy(target, {
  get(t, prop, receiver) {
    if (prop === 'create') {
      return async (params) => record(params)(await t.create(params));
    }
    if (prop === 'stream') {
      // Keep the real stream object — event handlers and all — and only
      // intercept the point where the finished message is available.
      return (params) => {
        const done = record(params);
        const s = t.stream(params);
        const final = s.finalMessage.bind(s);
        s.finalMessage = async () => done(await final());
        return s;
      };
    }
    const v = Reflect.get(t, prop, receiver);
    return typeof v === 'function' ? v.bind(t) : v;
  }
});

// Both surfaces, because geocoding moved to `beta.messages` for server-side
// fallback. Wrapping only `messages` would have left every geocoding call
// unrecorded and untallied — the run would still work, and the run directory
// and the cost line would quietly cover extraction alone.
const messages = wrapMessages(real.messages);
const betaMessages = wrapMessages(real.beta.messages);
const beta = new Proxy(real.beta, {
  get: (t, p, r) => {
    if (p === 'messages') return betaMessages;
    const v = Reflect.get(t, p, r);
    return typeof v === 'function' ? v.bind(t) : v;
  }
});
const anthropic = new Proxy(real, {
  get: (t, p, r) =>
    p === 'messages' ? messages : p === 'beta' ? beta : Reflect.get(t, p, r)
});
console.log(`model calls will be written to ${runDir}`);

const t0 = Date.now();
let failed = null;
try {
  await ingestNewsletter({ id, text }, sql, anthropic);
} catch (err) {
  // The row is already marked 'failed' with the message; this is for the exit
  // code and the operator's terminal.
  failed = err;
}
console.log(`finished in ${Math.round((Date.now() - t0) / 1000)}s`);
let cost = 0;
for (const [stage, s] of Object.entries(spend)) {
  if (!s.calls) continue;
  const c = (s.in * PRICES[stage].in + s.out * PRICES[stage].out) / 1e6;
  cost += c;
  console.log(`  ${stage.padEnd(8)} ${String(s.calls).padStart(2)} calls  ${s.in} in / ${s.out} out  $${c.toFixed(3)}`);
}
console.log(`model: ${calls} calls, $${cost.toFixed(3)} total  (bodies in ${runDir})`);

const [nl] = await sql`
  select status, title, sighting_count, error_message,
         lower(date_range)::text as date_from, (upper(date_range) - 1)::text as date_to
  from newsletters where id = ${id}`;
console.log('newsletter:', nl);
if (nl.status === 'complete') {
  const byMethod = await sql`
    select geo_method, count(*)::int as n, sum(case when needs_review then 1 else 0 end)::int as review
    from sightings where newsletter_id = ${id}
    group by geo_method order by n desc`;
  console.log('geo methods:', byMethod);
  // How many estimated placements the water mask rejects — the number the
  // geocoding changes are meant to move. Free: the mask is already in the
  // database.
  //
  // Per method, not pooled. 'ai' and 'sequence' are estimated by different
  // means (a location string against the gazetteer, versus an interpolation
  // between neighbours), and the quality bar in docs/runbook.md is read
  // against the method it was measured on. Pooling them would let a good
  // first pass hide a bad fourth stage.
  const water = await sql`
    with p as (
      select geo_method, st_setsrid(st_makepoint(lng, lat), 4326)::geography g
      from sightings
      where newsletter_id = ${id} and lat is not null
        and geo_method in ('ai', 'sequence')
    )
    select geo_method, count(*)::int as total,
           count(*) filter (where exists (
             select 1 from water_areas_sub w where st_covers(w.geom, p.g)))::int as wet
    from p group by geo_method order by geo_method`;
  for (const m of water) {
    console.log(`in water: ${m.wet}/${m.total} ${m.geo_method} placements (${(100 * m.wet / m.total).toFixed(1)}%)`);
  }
}
if (failed) {
  console.error('ingest failed:', failed.message ?? failed);
  process.exit(1);
}
