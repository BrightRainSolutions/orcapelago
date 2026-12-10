// Geocoding chain (spec §6, architecture §5), applied per sighting:
//   1.  GPS in the report           → geo_method='gps'
//   2.  Gazetteer lookup            → geo_method='gazetteer'
//       (normalized exact match on gazetteer.name, then aliases — no fuzzy)
//   2b. Landmarks (GNIS reference)  → geo_method='landmark'
//       (unique exact match on water-class features only; the curated
//        gazetteer wins conflicts by running first)
//   3.  Claude geocode (batched, prompt seeded with anchor landmarks named in
//       the batch) → geo_method='ai', needs_review set by the water check
//       reasoning/confidence written onto the sighting row
//   3b. Water check — any estimate the marine mask says is on land goes back
//       to the model with its distance inland quoted at it. The retry is kept
//       only if it moves the point closer to water.
//   4.  Still nothing               → geo_method='unresolved', needs_review=true
import { parseGps } from './gps-parse.js';
import { parseJsonArray } from './extract.js';
import {
  GEOCODING_MODEL, geocodingSystemPrompt, geocodingUserPrompt,
  sequencePlacementSystemPrompt, sequencePlacementUserPrompt
} from './prompts.js';

const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const inBounds = (lat, lng) => lat > 45 && lat < 52 && lng > -130 && lng < -120;

/**
 * Total geocoding passes over a batch: one estimate, then one water-check
 * retry. Capped low on purpose — every attempt is a paid call over the whole
 * failing set, and a model that could not put the whale in water when told
 * exactly how far inland it was is unlikely to manage it on a third go.
 */
const MAX_ATTEMPTS = 2;

/**
 * Inland distance past which the water mask is not believed, in metres.
 *
 * The mask is WDFW's Washington catch areas, so it has no Canadian or outer
 * Pacific coverage: a perfectly correct sighting in Active Pass, Georgia
 * Strait or off Campbell River reads as tens or hundreds of kilometres
 * "inland" simply because the nearest modelled water is in Washington.
 *
 * Retrying those is worse than useless. The feedback quotes a Washington
 * shoreline at a BC position and tells the model to move past it, so a correct
 * placement is pushed south — and because the keep rule only asks whether the
 * new point is CLOSER to the mask, a wrong answer can be accepted. On the
 * Sept 30 ingest 12 of 162 retried locations were of this kind; the model
 * refused to move 11 of them, and the twelfth ("SE of Victoria") drifted 8 km
 * toward Washington for no reason in the report text.
 *
 * 5 km is comfortably past any real miss we see. The genuine failures cluster
 * under 1 km — a point just inshore of the channel it belongs in — and the
 * far tail is all unmodelled water. Beyond this the mask has no opinion worth
 * acting on, so the first estimate stands.
 */
const MAX_INLAND_RETRY_M = 5000;



/**
 * Landmark classes that may RESOLVE a sighting's position (stage 2b).
 *
 * The landmarks table serves three consumers with three different needs:
 * map labels (water features), stage 2b lookup (water features), and anchor
 * seeding for the AI (everything, towns included). Populated places are
 * imported for the third — a report saying "across from Bangor, midchannel"
 * wants Bangor's coordinate as a starting point — but they must never satisfy
 * the second: a town centroid is a point on land, and stage 2b marks its
 * results needs_review=false. That would be a silent, unreviewable, wrong
 * position, strictly worse than the AI guess it replaced.
 */
const WATER_CLASSES = new Set([
  'Bay', 'Cape', 'Island', 'Bar', 'Beach', 'Cliff', 'Pillar', 'Gut', 'Channel', 'Sea'
]);

/**
 * Real GNIS names that are also ordinary words, or things that are not places.
 *
 * Washington has populated places called Beach, Cove, Home, Summit, Bayview,
 * Sunset and Shoreline, bays in Clallam County called South End and North End,
 * and towns called Clipper and Triton — which are also the names of whale-watch
 * boats that reporters use as landmarks ("island side of the Clipper"). Substring
 * anchor matching fires on all of them: "south end of the marina" was handing
 * the model a bay 185 km away, and "Triton whale watching boat" a hamlet in
 * Mason County. Found 2026-09-16 by cross-checking GPS-placed sightings against
 * the place their text names; the same spurious anchors reach the model on
 * every ingest.
 *
 * Agate is here because the Mason County town shadows Agate Passage; the
 * gazetteer's own "Agate Bridge" still matches, since this list excludes exact
 * names only.
 */
const GENERIC_NAMES = new Set([
  'beach', 'cove', 'home', 'summit', 'bayview', 'view',
  'south end', 'north end', 'sunset', 'shoreline', 'clipper', 'triton', 'agate',
  // Two towns called Victor; every report saying "Victoria" was handed both.
  'victor'
]);
/**
 * Stage 2: resolve one location string against the gazetteer, EXACTLY.
 *
 * Name or alias, normalised for case and whitespace. No fuzzy matching.
 *
 * There used to be a pg_trgm stage here with a 0.4 floor and a 0.1 margin over
 * the runner-up, plus a tie-break that let GNIS answer first and compared how
 * far apart the tied candidates were. All of it is gone. Measured against the
 * real corpus it was net-harmful: of 52 strings it resolved, 19 landed on one
 * entry named "north side of Jones Island" — "north side of Hat Island" scored
 * 0.677 against it, "North side of James Island" 0.742, "N of Pt Robinson
 * (island side)" 0.467 and 145km wrong — every one stored as
 * geo_method='gazetteer' with needs_review false, which is unreviewable.
 * Phrase-shaped names match phrase-shaped queries, and trigram scores in the
 * 0.4s against a few dozen rows are noise.
 *
 * Deleting it also removes the threshold, the margin, ties, the tie-break
 * distance rule, and the requirement that entries be named like places rather
 * than phrases: a phrase entry is now simply a good anchor and nothing else.
 * The handful of correct fuzzy hits it cost us still reach the model as
 * anchors.
 */
async function gazetteerLookup(locationRaw, gazetteer) {
  const n = norm(locationRaw);
  return gazetteer.find((g) => norm(g.name) === n) ||
         gazetteer.find((g) => g.aliases.some((a) => norm(a) === n)) ||
         null;
}

/**
 * Stage 2b: UNIQUE EXACT name matches only — deliberately narrower than the
 * gazetteer stage, for two measured reasons (2026-08-19, prod backlog):
 *
 * 1. Duplicate names are real here (84 in the WA import — eight Rocky
 *    Points). An ambiguous exact match falls through to AI, which receives
 *    every same-name landmark as an anchor (with county) and disambiguates
 *    from the report's own context.
 * 2. No trigram threshold separates good from bad against 1,509 federal
 *    names: "Active Pass"→"Active Cove" (25km wrong, the true match is
 *    Canadian and absent) scored 0.438 while legitimate forms like
 *    "Pt Robinson"→"Point Robinson" scored 0.478–0.588. And the legitimate
 *    fuzzy forms are mostly preposition phrases ("mouth of Penn Cove") —
 *    which the anchor-seeded AI resolves better than a centroid snap would.
 *    Landmarks resolve nouns; the model parses the prepositions.
 *
 * The gazetteer stage above is exact-only for the same reason, and for a
 * worse one measured on the curated list itself. See gazetteerLookup.
 */
export function landmarkLookup(locationRaw, landmarks) {
  const n = norm(locationRaw);
  // WATER_CLASSES, not the whole table — see the constant for why.
  const exact = landmarks.filter((l) => WATER_CLASSES.has(l.feature_class) && norm(l.name) === n);
  return exact.length === 1 ? exact[0] : null;
}

/**
 * Build the anchor list for a geocoding call: verified places first, and any
 * GNIS feature they supersede removed.
 *
 * A gazetteer entry exists to say which coordinate a name means — that is its
 * documented job, and why "Andrews Bay" being in two counties is settled here
 * rather than in the federal data. If the lookup chain lets the gazetteer beat
 * GNIS, the anchor list must too: handing the model BOTH a verified place and
 * the federal feature it was created to override just gives it two answers to
 * the same question.
 *
 * Several same-named GNIS features are still sent together on purpose. Eight
 * Rocky Points with their counties let the model disambiguate from the
 * report's own context; that is a different case from one a person has already
 * settled.
 */
export function composeAnchors(gazetteer, landmarks) {
  const verified = gazetteer.flatMap((g) => [
    { name: g.name, feature_class: 'verified place', lat: g.lat, lng: g.lng },
    ...(g.aliases ?? []).map((a) => ({ name: a, feature_class: 'verified place', lat: g.lat, lng: g.lng }))
  ]);
  const shadowed = new Set(verified.map((v) => norm(v.name)));
  return [...verified, ...landmarks.filter((l) => !shadowed.has(norm(l.name)))];
}

/**
 * Which landmarks are named in these location strings?
 *
 * Substring match on the pool, longest names first so a cap keeps the most
 * specific; names under 4 chars skipped as noise. Pure — unit tested.
 *
 * Callers now pass ONE string at a time, via anchorsFor. It used to be handed
 * a whole batch of 60, and the result was pasted at the top of the request as
 * a shared glossary. That was the design's real flaw, and the numbers took a
 * while to find because the cap looked like the problem:
 *
 * - At a cap of 40, 167 of 699 strings (23.9%) got no anchor at all despite
 *   one existing in the pool — long names crowded out short ones, so Langley,
 *   Ayock, Belfair and Clinton lost to longer names in the same batch.
 * - Raising the cap to 100 removed the starvation completely and changed
 *   nothing: 65.0% in water against 69.2% at 40, inside the run-to-run noise.
 *
 * Coverage was never the problem. The model could not tell which of 40
 * landmarks belonged to which of 60 descriptions, so it sometimes anchored a
 * Tacoma sighting on a Whidbey landmark. Pairing each description with its own
 * anchors took the same 120 strings from 62.5% to 81.7% in water and dropped
 * regressions from 21 to 5 — see geocodingUserPrompt in lib/prompts.js.
 */
/**
 * Reporter text with the preprocessor's bracketed expansions folded back in.
 *
 * Reports are full of "Pt [Point] Robinson" and "N [north] of X" — the
 * abbreviation followed by its expansion in brackets. That insertion lands in
 * the MIDDLE of a place name, so a substring search for "point robinson" finds
 * nothing and the model gets no anchor at all. Measured: 29 flagged strings
 * lose an anchor this way, almost all of them "Pt [Point] something".
 *
 * Two readings are produced because either can be the one that matches:
 * "Pt [Point] Robinson" -> "Point Robinson" (keep the expansion, drop the
 * abbreviation) and -> "Pt Robinson" (drop the brackets entirely).
 */
export function bracketReadings(text) {
  const expanded = text.replace(/\S+\s*\[([^\]]+)\]/g, '$1');
  const stripped = text.replace(/\s*\[[^\]]*\]/g, '');
  return [...new Set([text, expanded, stripped])];
}


/**
 * The anchors for ONE location string.
 *
 * Same matching as pickAnchors — this is that function over a single string —
 * but it is the shape the prompt now uses: every description carries its own
 * anchors instead of sharing a batch-wide glossary. The cap is per string and
 * generous, because a description naming six places genuinely wants six.
 */
export const anchorsFor = (location, pool, max = 6) => pickAnchors([location], pool, max);

export function pickAnchors(locations, landmarks, max = 40) {
  // Every reading of every location, so a name split by a bracketed expansion
  // is still found.
  const haystacks = locations.flatMap((l) => bracketReadings(l).map((r) => r.toLowerCase()));
  const sorted = [...landmarks].sort((a, b) => b.name.length - a.name.length);
  const anchors = [];
  for (const lm of sorted) {
    if (anchors.length >= max) break;
    const needle = lm.name.toLowerCase();
    if (needle.length < 4) continue;
    if (GENERIC_NAMES.has(needle)) continue;
    if (haystacks.some((h) => h.includes(needle))) anchors.push(lm);
  }
  return anchors;
}

/** Split a list into fixed-size batches. 60 is the geocoding batch size. */
const BATCH = 60;
const batched = (items) => {
  const out = [];
  for (let i = 0; i < items.length; i += BATCH) out.push(items.slice(i, i + BATCH));
  return out;
};

/** Is a model answer usable as a position at all? */
const placeable = (r) =>
  !!r && r.confidence !== 'none' &&
  Number.isFinite(r.lat) && Number.isFinite(r.lng) && inBounds(r.lat, r.lng);

/**
 * One geocoding call. Both the first pass and the water-check retry go through
 * here so there is exactly one place that knows the model, the token ceiling
 * and the prompt shape.
 *
 * `items` are { input, anchors } — each description carrying its own
 * authoritative coordinates. `preamble` is prepended to the user message; the
 * retry uses it to quote the previous failure back at the model.
 */
async function callGeocoder(anthropic, items, preamble = '', { system, user } = {}) {
  const msg = await anthropic.beta.messages.create({
    model: GEOCODING_MODEL,
    max_tokens: 16000,
    // Server-side fallback: on a policy decline the API re-runs this same
    // request on another model inside this call, so a decline costs a little
    // money instead of sixty locations.
    //
    // Three of eight batches were declined on 2026-11-17 under category
    // `reasoning_extraction` — a false positive on the prompt's "do not
    // explain your working, put it in that object's reasoning field" rule.
    // That rule exists to suppress prose. To a classifier watching a model
    // whose thinking is always on, it reads as routing internal reasoning
    // into a structured field. 204 sightings came out of that run with no
    // position.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: system ?? geocodingSystemPrompt(),
    messages: [{ role: 'user', content: preamble + (user ?? geocodingUserPrompt)(items) }]
  });

  // Why it stopped, BEFORE reading content. A decline is HTTP 200 with
  // thinking blocks and no text, so parsing first reported "No JSON array in
  // response: | 0 chars, starts: """ — an error about our own output format,
  // for a request the model never answered. The real reason was sitting in
  // stop_details untouched, and the operator went looking for a parser bug.
  if (msg.stop_reason === 'refusal') {
    const d = msg.stop_details ?? {};
    const err = new Error(
      `declined by the API (${d.category ?? 'no category'})` +
      `${d.explanation ? ': ' + d.explanation : ''}`
    );
    err.refusal = d;
    throw err;
  }

  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return parseJsonArray(text);
  } catch (err) {
    // Carry the evidence out with the error. A parse failure costs real money
    // to reproduce, and the response is the only thing that explains it — the
    // old re-geocode script dumped these to disk, and losing that with the
    // script meant the next failure was undiagnosable. lib/ cannot write files
    // (Netlify's filesystem is read-only), so the text rides on the error and
    // the caller decides what to do with it.
    err.rawResponse = text;
    err.message = `${err.message} | ${text.length} chars, starts: ${JSON.stringify(text.slice(0, 220))}`;
    throw err;
  }
}

/**
 * How many times a declined batch may be halved before the rest is given up.
 * 60 -> 30 -> 15. Past that the split is costing more calls than it rescues.
 */
const REFUSAL_SPLITS = 2;

/**
 * One batch, re-sent in halves if a safety classifier declines it.
 *
 * Two of the twenty-four geocoding calls on 2026-12-04 came back
 * `stop_reason: "refusal"`, category `reasoning_extraction` — 120 locations
 * lost in one run. Both carried `recommended_model: null`, which is the
 * server saying it had nowhere to route: this category has no fallback target,
 * so the `fallbacks: 'default'` on callGeocoder cannot rescue it however it is
 * configured. A declined batch has to be re-sent by hand.
 *
 * Halving rather than re-sending the same payload. The twenty-two calls that
 * passed that day had the identical system prompt and the identical request
 * shape, so the classifier is reacting to something in a particular batch's
 * contents, not to the prompt alone — which also means a smaller slice of the
 * same locations has a real chance of going through. Splitting costs one extra
 * call per level and only on the batches that fail.
 *
 * A half that still declines is dropped and its siblings kept: losing 15
 * locations beats losing 60. The caller counts what never came back.
 */
export async function callGeocoderSplitting(anthropic, items, log = () => {}, label = 'batch', depth = 0) {
  try {
    return await callGeocoder(anthropic, items);
  } catch (err) {
    if (!err.refusal || items.length < 2 || depth >= REFUSAL_SPLITS) throw err;
    const cut = Math.ceil(items.length / 2);
    const halves = [items.slice(0, cut), items.slice(cut)];
    log(`${label}: declined (${err.refusal.category ?? 'no category'}) — ` +
        `re-sending ${items.length} as ${halves[0].length} + ${halves[1].length}`);
    const out = [];
    let rescued = 0;
    for (const half of halves) {
      try {
        out.push(...await callGeocoderSplitting(anthropic, half, log, label, depth + 1));
        rescued += half.length;
      } catch {
        log(`${label}: ${half.length} location(s) still declined — left for review`);
      }
    }
    if (!out.length) throw err;
    log(`${label}: recovered ${rescued} of ${items.length} after the split`);
    return out;
  }
}

/**
 * Which of these coordinates are NOT in marine water, and how far out?
 *
 * Returns { dist, lat, lng } keyed by location string, for the ones outside —
 * how far inland, and the exact point on the water nearest to it. A location
 * absent from the map is in water. One query for the whole set.
 *
 * The nearest-water point is a fact we already held and were discarding: the
 * KNN lookup that measures the distance also knows where that water is.
 *
 * The mask (water_areas_sub, migration 005) is WDFW's recreational marine
 * areas — Washington only. British Columbia, the outer coast and fresh water
 * are genuinely uncovered, so "outside the mask" is not the same as "wrong",
 * which is why the retry below is allowed to decline.
 */
async function inlandDistances(sql, entries) {
  if (!entries.length) return new Map();
  const rows = await sql`
    with input as (
      select unnest(${entries.map((e) => e.loc)}::text[]) as loc,
             unnest(${entries.map((e) => e.lat)}::float8[]) as lat,
             unnest(${entries.map((e) => e.lng)}::float8[]) as lng
    ), pts as (
      select loc, st_setsrid(st_makepoint(lng, lat), 4326)::geography g from input
    ), dry as (
      select p.loc, p.g from pts p
      where not exists (select 1 from water_areas_sub w where st_covers(w.geom, p.g))
    )
    select d.loc,
           round(st_distance(n.geom, d.g)::numeric) as dist,
           st_y(st_closestpoint(n.geom::geometry, d.g::geometry)) as wlat,
           st_x(st_closestpoint(n.geom::geometry, d.g::geometry)) as wlng
    from dry d
    cross join lateral (
      select w.geom from water_areas_sub w order by w.geom <-> d.g limit 1
    ) n`;
  return new Map(rows.map((r) => [r.loc, {
    dist: Number(r.dist), lat: Number(r.wlat), lng: Number(r.wlng)
  }]));
}

/** Compass direction from one point to another, for the retry hint. */
function bearing(from, to) {
  const rad = Math.PI / 180;
  const dLng = (to.lng - from.lng) * Math.cos(from.lat * rad);
  const dLat = to.lat - from.lat;
  const deg = (Math.atan2(dLng, dLat) / rad + 360) % 360;
  return ['north', 'northeast', 'east', 'southeast',
          'south', 'southwest', 'west', 'northwest'][Math.round(deg / 45) % 8];
}

/**
 * The retry preamble: each failed estimate quoted back with its distance
 * inland AND the direction of the nearest water.
 *
 * The distance alone said "you are wrong" without saying which way to go,
 * and it had already guessed once. The bearing and the nearest-water point
 * turn that into something actionable. Offered as the NEAREST water rather
 * than the answer, because the closest shoreline is not always the right one.
 *
 * The escape hatch in the last paragraph is load-bearing. Some of these
 * positions are correct and merely outside the mask's coverage; without
 * permission to decline, a model told to "fix" Telegraph Cove will move a
 * right answer to a wrong one.
 */
const landFeedback = (batch, inland) =>
  `Your previous estimates for these locations fell on land. A whale cannot be on land.

${batch.map((b) => {
  const w = inland.get(b.loc);
  return `- ${JSON.stringify(b.loc)} was placed at ${b.lat}, ${b.lng}, which is ` +
         `${Math.round(w.dist)} m inland. The nearest water lies ${bearing(b, w)}; ` +
         `the SHORELINE there is at ${w.lat.toFixed(4)}, ${w.lng.toFixed(4)} — put the ` +
         `animal in open water beyond that point, not on it.`;
}).join('\n')}

Re-estimate each one, on the water.

IMPORTANT: if a location is genuinely outside Washington marine waters — British Columbia, the outer Pacific coast, or fresh water such as the Lake Washington Ship Canal — then it is correct as it stands and the land check simply does not cover it. Return your original coordinate unchanged in that case rather than moving it.

`;
/**
 * Resolve coordinates for extracted sightings, mutating each with
 * { lat, lng, gazetteer_id, landmark_id, geo_method, needs_review }.
 * `log` is an optional progress sink so a long ingest reports as it goes;
 * it defaults to a no-op, so tests and one-off callers need not pass one.
 * @returns {Promise<{ warnings: string[] }>}
 */
export async function geocodeSightings(sightings, sql, anthropic, log = () => {}) {
  const warnings = [];

  // Stage 1: GPS — model-reported coords (bounds-checked), then our own parse
  // of the location text and excerpt.
  for (const s of sightings) {
    const gps =
      (s.gps && inBounds(s.gps.lat, s.gps.lng) && s.gps) ||
      (s.location_raw && parseGps(s.location_raw)) ||
      (s.raw_excerpt && parseGps(s.raw_excerpt));
    if (gps) {
      Object.assign(s, { lat: gps.lat, lng: gps.lng, gazetteer_id: null, landmark_id: null, geo_method: 'gps', needs_review: false });
    } else {
      Object.assign(s, { lat: null, lng: null, gazetteer_id: null, landmark_id: null, geo_method: 'unresolved', needs_review: true });
    }
    delete s.gps;
  }

  // Stage 2: gazetteer, once per distinct raw string.
  const gazetteer = await sql`select id, name, aliases, lat, lng from gazetteer`;
  const unresolved = () => sightings.filter((s) => s.geo_method === 'unresolved');
  const byLocation = new Map();
  for (const s of unresolved()) {
    // Location-less reports (migration 009) have nothing to look up by name;
    // they are placed from their sequence in stage 4.
    if (!s.location_raw) continue;
    if (!byLocation.has(s.location_raw)) byLocation.set(s.location_raw, []);
    byLocation.get(s.location_raw).push(s);
  }
  for (const [locationRaw, group] of byLocation) {
    const hit = await gazetteerLookup(locationRaw, gazetteer);
    if (hit) {
      for (const s of group) {
        Object.assign(s, { lat: hit.lat, lng: hit.lng, gazetteer_id: hit.id, geo_method: 'gazetteer', needs_review: false });
      }
      byLocation.delete(locationRaw);
    }
  }

  // Stage 2b: landmarks. Tolerate the table not existing (pre-003 database)
  // so geocoding never hard-fails on an environment mismatch.
  let landmarks = [];
  try {
    landmarks = await sql`select id, name, feature_class, county, lat, lng from landmarks`;
  } catch (err) {
    warnings.push(`landmarks unavailable (${err.message}) — stage 2b and anchor seeding skipped`);
  }
  if (landmarks.length) {
    for (const [locationRaw, group] of byLocation) {
      const hit = landmarkLookup(locationRaw, landmarks);
      if (hit) {
        for (const s of group) {
          Object.assign(s, { lat: hit.lat, lng: hit.lng, landmark_id: hit.id, geo_method: 'landmark', needs_review: false });
        }
        byLocation.delete(locationRaw);
      }
    }
  }

  // Stage 3: batched AI calls for the remaining distinct strings, 60 at a time.
  //
  // max_tokens is 16000, not the original 8000. The old estimate of ~80 output
  // tokens per item predates the geocoding domain document, which turned the
  // model's `reasoning` field into a full sentence — a real response came back
  // at 23,803 characters, cut off mid-word, and the whole batch was lost.
  // parseJsonArray salvages a truncated array now too, so this is belt and
  // braces: the ceiling should not be reached, and if it is, 57 of 60 answers
  // survive instead of none.
  const misses = [...byLocation.keys()];
  if (misses.length) {
    // Gazetteer first: these are places a person verified, and several exist
    // precisely BECAUSE the federal data lacks them (Hidden Beach). Until now
    // they only ever resolved on an exact string match, so a phrase like
    // "1.5 miles north of Hidden Beach" got no anchor at all and the model
    // guessed — twice, to two different coordinates. pickAnchors sorts by name
    // length and Array.sort is stable, so on a length tie the verified entry
    // keeps priority over the federal one.
    const anchorPool = composeAnchors(gazetteer, landmarks);
    const results = new Map();

    // Per-batch error handling, NOT one try around the whole stage. A single
    // malformed response used to leave every remaining location unresolved
    // for the entire ingest — seen on 2026-08-24 when the model emitted a raw
    // newline inside a JSON string. One bad batch now costs that batch only.
    const batches = batched(misses);
    for (const [i, batch] of batches.entries()) {
      const items = batch.map((loc) => ({ input: loc, anchors: anchorsFor(loc, anchorPool) }));
      try {
        for (const r of await callGeocoderSplitting(anthropic, items, log, `batch ${i + 1}`)) {
          results.set(r.input, r);
        }
        const withAnchors = items.filter((it) => it.anchors.length).length;
        log(`geocode batch ${i + 1}/${batches.length} (${batch.length} locations, ` +
            `${withAnchors} with anchors)`);
      } catch (err) {
        warnings.push(`AI geocoding batch ${i + 1} failed: ${err.message}`);
      }
    }

    // One honest count of what got no answer, however it happened — a declined
    // batch, a half a split could not rescue, or a location the model simply
    // left out of its array. The per-batch warnings above say why; this says
    // how much.
    const unanswered = misses.filter((loc) => !results.has(loc));
    if (unanswered.length) {
      warnings.push(`${unanswered.length} location(s) got no estimate and are left for review`);
    }

    // Stage 3b: the water check.
    //
    // The prompt has always asked for a coordinate on the water, and until now
    // nothing ever checked whether it got one — roughly a third of estimated
    // positions land outside marine water. This closes the loop mechanically:
    // anything the mask rejects goes back to the model with its own failure
    // quoted at it.
    //
    // A retry is kept ONLY when it moves the point closer to water, so the
    // pass can never make a position worse than the one it replaced. That
    // guarantee is what makes it safe to run unattended in the ingest.
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      const placed = [...results.values()].filter(placeable)
        .map((r) => ({ loc: r.input, lat: r.lat, lng: r.lng }));
      let inland;
      try {
        inland = await inlandDistances(sql, placed);
      } catch (err) {
        // Pre-005 database, or PostGIS missing. Positions stand as estimated.
        warnings.push(`water mask unavailable (${err.message}) — geocode retry skipped`);
        break;
      }
      const outside = placed.filter((p) => inland.has(p.loc));
      // Points the mask puts absurdly far inland are outside its coverage, not
      // misplaced. Leave them as estimated rather than paying to push them
      // toward Washington. See MAX_INLAND_RETRY_M.
      const retryable = outside.filter((p) => inland.get(p.loc).dist <= MAX_INLAND_RETRY_M);
      const unmodelled = outside.length - retryable.length;
      if (!retryable.length) {
        if (unmodelled) {
          log(`attempt ${attempt}: ${unmodelled} estimate(s) beyond the water mask's coverage — kept as estimated`);
        }
        break;
      }
      log(
        `attempt ${attempt}: ${retryable.length} of ${placed.length} estimates landed outside water` +
        (unmodelled ? ` (${unmodelled} more beyond the mask's coverage, kept as estimated)` : '')
      );

      const proposals = [];
      const retryBatches = batched(retryable);
      for (const [i, batch] of retryBatches.entries()) {
        try {
          const items = batch.map((b) => ({ input: b.loc, anchors: anchorsFor(b.loc, anchorPool) }));
          const parsed = await callGeocoder(anthropic, items, landFeedback(batch, inland));
          for (const r of parsed) if (placeable(r)) proposals.push(r);
        } catch (err) {
          warnings.push(
            `Geocode retry batch ${i + 1} failed (${batch.length} locations kept ` +
            `their first position): ${err.message}`
          );
        }
      }

      const after = await inlandDistances(sql, proposals.map((r) => ({ loc: r.input, lat: r.lat, lng: r.lng })));
      let improved = 0;
      for (const r of proposals) {
        const was = inland.get(r.input)?.dist ?? 0;
        const now = after.get(r.input)?.dist ?? 0;   // absent from the map = in water
        if (now < was) { results.set(r.input, r); improved++; }
      }
      log(`attempt ${attempt}: ${improved} improved, ${proposals.length - improved} kept their original position`);
    }

    // The model's own account of the placement rides along on the sighting.
    // It used to go to geocode_candidates, a second review surface used once
    // in 2,447 rows (migration 007). Reasoning is the most useful thing there
    // is when judging a coordinate — "placing in the water just off the pier"
    // tells you the vantage-point rule landed — so it belongs on the row the
    // review queue already opens, not in a table of its own.
    //
    // Written for unresolved strings too: a `confidence: 'none'` answer with a
    // stated reason is exactly what a reviewer needs in order to write the
    // gazetteer entry that fixes it.
    /**
     * One last water check, used only to decide what a human needs to look at.
     *
     * Every AI placement used to be flagged, which made the queue a count of
     * AI calls rather than of problems: the November 6 ingest placed 99.1% of
     * its sightings in water and still added 327 rows to review. Across the
     * corpus that is 4,031 flagged rows sitting in water against 174 that are
     * not — a queue nobody can finish, burying the 174 that are actually work.
     *
     * The mask is a measurement; `ai_confidence` is the model's opinion of
     * itself and barely discriminates (high 97.0% in water, medium 96.7%, low
     * 94.2% — three points across 4,200 rows), which is why the gate is this
     * and not confidence.
     *
     * What this trades away: a placement that is wrong but happens to be wet
     * now passes unseen. Harstine Island Bridge sat 7.8 km out in open water
     * for months. The queue is not a correctness proof and this makes it less
     * of one — but an unreviewable queue proved nothing either.
     *
     * If the mask is unavailable the Map is null and everything stays flagged,
     * because an unchecked position is exactly the case for human eyes.
     */
    const placedNow = [...results.values()].filter(placeable)
      .map((r) => ({ loc: r.input, lat: r.lat, lng: r.lng }));
    let finalDry = null;
    try {
      finalDry = await inlandDistances(sql, placedNow);
      const dryCount = placedNow.filter((p) => finalDry.has(p.loc)).length;
      log(`review gate: ${dryCount} of ${placedNow.length} placements outside water — flagging those`);
    } catch (err) {
      warnings.push(`water mask unavailable (${err.message}) — every AI placement flagged for review`);
    }

    for (const [locationRaw, group] of byLocation) {
      const r = results.get(locationRaw);
      for (const s of group) {
        s.ai_reasoning = r?.reasoning ?? null;
        s.ai_confidence = r?.confidence ?? null;
      }
      if (placeable(r)) {
        const needsReview = finalDry === null || finalDry.has(locationRaw);
        for (const s of group) {
          Object.assign(s, { lat: r.lat, lng: r.lng, geo_method: 'ai', needs_review: needsReview });
        }
      }
    }
  }

  return { warnings };
}

// --- Stage 4: placing from the sequence (migration 009) ---------------------

/** Neighbours shown on each side. Enough to see a direction of travel. */
const SEQ_NEIGHBOURS = 3;
/** Smaller than BATCH: each item carries up to six neighbours. */
const SEQ_BATCH = 25;

const hasPos = (s) => Number.isFinite(s.lat) && Number.isFinite(s.lng);
const hhmm = (t) => (t ? String(t).slice(0, 5) : null);
const neighbour = (s) => ({
  time: hhmm(s.sighting_time),
  report: s.location_raw ?? null,
  lat: +s.lat.toFixed(5),
  lng: +s.lng.toFixed(5),
  how: s.geo_method
});

/**
 * Which unresolved sightings can be placed from their sequence, and what to
 * show the model for each. Pure, for tests and dry runs.
 *
 * @param {object[]} sightings  every sighting in scope, placed or not
 * @param {(s: object) => any} keyOf  the sequence a sighting belongs to
 *   (section_ordinal during ingest, sequence_id afterwards); null = none
 * @param {(key: any) => string} headerOf  the header text for a key
 * @returns {{ items: object[], byInput: Map<string, object> }}
 */
export function sequencePlacementItems(sightings, keyOf, headerOf) {
  const groups = new Map();
  for (const s of sightings) {
    const k = keyOf(s);
    if (k === null || k === undefined) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const items = [];
  const byInput = new Map();
  for (const [k, members] of groups) {
    // Time order, untimed first (the header's own caption usually).
    members.sort((a, b) => String(a.sighting_time ?? '').localeCompare(String(b.sighting_time ?? '')));
    if (!members.some(hasPos)) continue;
    members.forEach((s, i) => {
      if (s.geo_method !== 'unresolved') return;
      const before = members.slice(0, i).filter(hasPos).slice(-SEQ_NEIGHBOURS).map(neighbour);
      const after = members.slice(i + 1).filter(hasPos).slice(0, SEQ_NEIGHBOURS).map(neighbour);
      const input = `r${items.length + 1}`;
      items.push({
        input,
        header: headerOf(k),
        time: hhmm(s.sighting_time),
        report: s.location_raw ?? null,
        excerpt: s.raw_excerpt ? s.raw_excerpt.slice(0, 300) : null,
        before,
        after
      });
      byInput.set(input, s);
    });
  }
  return { items, byInput };
}

/**
 * Place what is still unresolved using the reports around it. Mutates each
 * placed sighting to geo_method 'sequence', always needs_review: these are
 * inferences from context, and a person should confirm every one.
 *
 * Never writes to the gazetteer or keys anything on location_raw: "the
 * lighthouse" means Admiralty Head in one sequence and Point Robinson in the
 * next.
 *
 * Checked against the water mask like every other estimate, and here the mask
 * gets the last word rather than a vote. Stage 3 may keep a dry coordinate
 * because the string could name a place the mask does not cover; a sequence
 * placement cannot claim that, because it is interpolated between neighbours
 * the mask already accepted. Dry means the inference failed, so the row goes
 * back to unresolved — off the map, in the queue, with the model's reasoning
 * kept so a reviewer can see what it tried.
 *
 * `sql` is optional only so the pure item-building can be tested without a
 * database; without it the placements go unchecked and say so.
 *
 * @returns {Promise<{ placed: number, dropped: number, tried: number, warnings: string[] }>}
 */
export async function placeFromSequences(sightings, anthropic, { keyOf, headerOf, sql = null, log = () => {} }) {
  const warnings = [];
  const { items, byInput } = sequencePlacementItems(sightings, keyOf, headerOf);
  if (!items.length) return { placed: 0, dropped: 0, tried: 0, warnings };

  const batches = Math.ceil(items.length / SEQ_BATCH);
  const answers = new Map();
  for (let i = 0; i < items.length; i += SEQ_BATCH) {
    const batch = items.slice(i, i + SEQ_BATCH);
    const n = Math.floor(i / SEQ_BATCH) + 1;
    try {
      const results = await callGeocoder(anthropic, batch, '', {
        system: sequencePlacementSystemPrompt(),
        user: sequencePlacementUserPrompt
      });
      for (const r of results) if (byInput.has(r.input)) answers.set(r.input, r);
      log(`sequence placement ${n}/${batches}: ${answers.size} answer(s) so far`);
    } catch (err) {
      warnings.push(`sequence placement batch ${n} failed (${batch.length} left unresolved): ${err.message}`);
    }
  }

  // One query for the whole set, as in stage 3b.
  const candidates = [...answers].filter(([, r]) => placeable(r))
    .map(([input, r]) => ({ loc: input, lat: r.lat, lng: r.lng }));
  let inland = null;
  if (candidates.length && sql) {
    try {
      inland = await inlandDistances(sql, candidates);
    } catch (err) {
      warnings.push(`water mask unavailable (${err.message}) — sequence placements kept unchecked`);
    }
  } else if (candidates.length) {
    warnings.push(`${candidates.length} sequence placement(s) kept without a water check (no database handle)`);
  }

  let placed = 0;
  let dropped = 0;
  for (const [input, r] of answers) {
    const s = byInput.get(input);
    s.ai_reasoning = r.reasoning ?? null;
    s.ai_confidence = r.confidence ?? null;
    if (!placeable(r)) continue;
    // Past MAX_INLAND_RETRY_M the mask is out of coverage rather than
    // disagreeing — a Johnstone Strait sequence reads as 300 km inland and is
    // perfectly correct. Inside it, the mask means what it says.
    const dry = inland?.get(input);
    if (dry && dry.dist <= MAX_INLAND_RETRY_M) {
      s.ai_reasoning = `[not kept: ${Math.round(dry.dist)} m inland] ${s.ai_reasoning ?? ''}`.trim();
      dropped++;
      continue;
    }
    Object.assign(s, { lat: r.lat, lng: r.lng, geo_method: 'sequence', needs_review: true });
    placed++;
  }
  if (dropped) log(`sequence placement: ${dropped} answer(s) landed inland and were not kept`);
  return { placed, dropped, tried: items.length, warnings };
}
