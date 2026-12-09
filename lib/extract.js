// Extraction stage (spec §6): per-chunk Claude calls + strict-JSON parsing,
// then cross-chunk dedupe.
import { MODEL, extractionSystemPrompt, extractionUserPrompt } from './prompts.js';
import { assignSections } from './sequences.js';

const SPECIES_KEYS = new Set([
  'southern_resident', 'northern_resident', 'biggs', 'gray', 'humpback', 'minke',
  'unidentified_orca', 'unidentified_baleen', 'other'
]);

// Keep in sync with the vocabulary described in lib/prompts.js and the
// badges in src/components/SightingPanel.vue (same dance as species — see
// README "Ingesting a newsletter").
const DETECTION_METHODS = new Set(['visual', 'hydrophone', 'webcam']);

/**
 * Recover complete objects from a truncated JSON array (response cut off at
 * max_tokens): trim back to the last parseable object boundary and close
 * the array.
 */
export function salvageTruncatedArray(text) {
  const start = text.indexOf('[');
  if (start === -1) return null;
  let candidate = text.slice(start);
  for (let i = 0; i < 500; i++) {
    const cut = candidate.lastIndexOf('}');
    if (cut === -1) return null;
    candidate = candidate.slice(0, cut + 1);
    try {
      const parsed = JSON.parse(`${candidate}]`);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* trim further back */ }
    candidate = candidate.slice(0, -1);
  }
  return null;
}

/**
 * Escape raw control characters that appear INSIDE JSON string values.
 *
 * Models occasionally emit a literal newline inside a quoted value — seen in
 * production geocoding on 2026-08-24, where one such response would otherwise
 * have abandoned every remaining location in the batch. JSON forbids raw
 * control characters in strings, so this is malformed output, not our data:
 * no stored location_raw contains one.
 *
 * Walks the text tracking whether it is inside a string, respecting
 * backslash escapes, and re-encodes any control character it finds there.
 * Characters outside strings (the newlines that make the JSON readable) are
 * left alone.
 */
export function repairControlChars(text) {
  const BACKSLASH = String.fromCharCode(92);
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (escaped) { out += ch; escaped = false; continue; }
    if (ch === BACKSLASH) { out += ch; escaped = true; continue; }
    if (ch === '"') { inString = !inString; out += ch; continue; }
    if (inString && ch.charCodeAt(0) < 0x20) {
      // JSON.stringify produces the correct escape without this file needing
      // to contain one.
      out += JSON.stringify(ch).slice(1, -1);
      continue;
    }
    out += ch;
  }
  return out;
}

/** Parse a model response that should be a bare JSON array. */
export function parseJsonArray(text) {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    const direct = JSON.parse(trimmed);
    if (Array.isArray(direct)) return direct;
  } catch { /* fall through */ }

  // Where might the array actually begin?
  //
  // indexOf('[') alone is wrong twice over. Reports carry the preprocessor's
  // bracketed expansions — "Wonn Rd [Road]", "N [north] of X" — so a stray '['
  // shows up inside prose whenever the model quotes a description back. And it
  // does quote them: given per-item anchors it will happily open with "I'll
  // work through each one carefully. 1. **"1 mile north of Langley"** — Langley
  // anchor: 48.042, -122.403..." before emitting any JSON. Slicing from the
  // first bracket then starts mid-sentence and nothing parses.
  //
  // So collect every '[' that is followed by '{' — the shape an array of
  // objects actually starts with — and try them in order, falling back to the
  // first bracket of any kind if none qualifies.
  const candidates = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== '[') continue;
    let j = i + 1;
    while (j < trimmed.length && trimmed.charCodeAt(j) <= 32) j++;
    if (trimmed[j] === '{') candidates.push(i);
  }
  if (!candidates.length) {
    const only = trimmed.indexOf('[');
    if (only === -1) throw new Error(`No JSON array in response: ${trimmed.slice(0, 120)}`);
    candidates.push(only);
  }

  // A truncated response has no closing bracket at all, so the slice runs to
  // the end of what arrived and only salvage can read it. That is exactly the
  // case that lost two geocoding batches: 57 of 60 objects present, discarded
  // for want of a "]".
  // Deliberately NOT lastIndexOf(']') to find the end. Reporter text carries
  // the preprocessor's own bracketed expansions — "Wonn Rd [Road] beach
  // access", "[Point]", "[north]" — so the last ']' in a response is usually
  // inside a string, and slicing there cuts the array mid-object. On a real
  // response that truncated 56 usable objects down to 12. Take everything from
  // the opening bracket and let the parsers below find the true end.
  // Try each candidate start, raw and control-character-repaired, and keep
  // whichever salvages MORE objects. Returning the first non-empty result was
  // not enough: on a real truncated response the raw reading stalled at 12
  // objects where the repaired reading recovered 57.
  let best = null;
  for (const start of candidates) {
    const slice = trimmed.slice(start);
    for (const candidate of [slice, repairControlChars(slice)]) {
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* not whole; try salvaging it */ }
      const salvaged = salvageTruncatedArray(candidate);
      if (salvaged?.length && (!best || salvaged.length > best.length)) best = salvaged;
    }
  }
  if (best) return best;
  throw new Error('Response JSON is not a parseable array');
}

const asArray = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const asStr = (v, max = 1000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Validate/coerce one raw model sighting; null → drop (with reason pushed to warnings). */
function normalizeSighting(raw, chunk, warnings) {
  const date = asStr(raw.sighting_date, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    warnings.push(`dropped sighting without valid date (${chunk.speciesBanner}): ${asStr(raw.location_raw, 60) ?? '?'}`);
    return null;
  }
  // A report with no place of its own is kept (migration 009): it belongs to
  // a sequence and takes its position from its neighbours. One with neither a
  // location nor its own words is nothing to review, so that still drops.
  const locationRaw = asStr(raw.location_raw, 500);
  const excerpt = asStr(raw.raw_excerpt, 600);
  if (!locationRaw && !excerpt) {
    warnings.push(`dropped sighting without location_raw or excerpt on ${date}`);
    return null;
  }
  // An out-of-vocabulary species gets coerced to the section's species. That
  // is precisely how a newsletter's unrecognised species banner ends up
  // mislabelled in the database, so record it rather than swallowing it.
  // The message carries no per-sighting detail so repeats collapse on dedupe.
  let species = chunk.species;
  if (SPECIES_KEYS.has(raw.species)) {
    species = raw.species;
  } else if (raw.species) {
    warnings.push(
      `unknown species "${String(raw.species).slice(0, 40)}" in the ` +
      `${chunk.speciesBanner} section — stored as ${chunk.species}`
    );
  }
  // Out-of-vocabulary detection methods are dropped, with the same
  // no-per-sighting-detail warning style as species so repeats read as one.
  const detectionMethods = [];
  for (const m of asArray(raw.detection_methods)) {
    if (DETECTION_METHODS.has(m)) {
      detectionMethods.push(m);
    } else {
      warnings.push(`unknown detection method "${String(m).slice(0, 30)}" — dropped`);
    }
  }
  const time = asStr(raw.sighting_time, 8);
  const gps =
    raw.gps && Number.isFinite(raw.gps.lat) && Number.isFinite(raw.gps.lng)
      ? { lat: raw.gps.lat, lng: raw.gps.lng }
      : null;
  return {
    sighting_date: date,
    sighting_time: time && /^\d{1,2}:\d{2}/.test(time) ? time : null,
    species,
    species_raw: asStr(raw.species_raw, 100),
    pod_or_group: asStr(raw.pod_or_group, 200),
    individual_ids: asArray(raw.individual_ids),
    ...normalizeCount(raw),
    direction: asStr(raw.direction, 50),
    behaviors: asArray(raw.behaviors),
    detection_methods: detectionMethods,
    location_raw: locationRaw,
    gps,
    summary: asStr(raw.summary, 500),
    raw_excerpt: excerpt,
    // Which header the model read this under. Used only to pick a sequence
    // (lib/sequences.js), and only if it is one of the chunk's own headers.
    header: asStr(raw.header, 300),
    reporter: asStr(raw.reporter, 200),
    report_kind: ['header_summary', 'timestamped', 'form_submission'].includes(raw.report_kind)
      ? raw.report_kind
      : null
  };
}

/**
 * count / count_max / count_text, coerced. A low end above the high end is the
 * model swapping them; an exact count whose high end went missing is restored
 * from its own words, so a null count_max means open-ended and nothing else.
 */
export function normalizeCount(raw) {
  const int = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  let lo = int(raw.count);
  let hi = int(raw.count_max);
  const text = asStr(raw.count_text, 60);
  if (lo === null && hi !== null) lo = hi;
  if (lo !== null && hi !== null && hi < lo) [lo, hi] = [hi, lo];
  // A null high end means open-ended ("6+", "at least 10"), and src/format.js
  // publishes it as "4+". So an exact count that arrives without one is a
  // claim the report never made. The prompt asks for "4" -> 4, 4 and the model
  // usually obliges; when it does not, its own words settle it, because a
  // count_text that is just the number is exact by definition.
  if (lo !== null && hi === null && text?.trim() === String(lo)) hi = lo;
  return { count: lo, count_max: hi, count_text: lo === null ? null : text };
}

/**
 * Dedupe across chunk boundaries: same date+time+location_raw → keep one.
 * A location-less row keys on its excerpt instead, or two different
 * "still there" updates at one time would collapse into one.
 */
export function dedupeSightings(sightings) {
  const seen = new Set();
  return sightings.filter((s) => {
    const where = s.location_raw ?? `excerpt:${s.raw_excerpt ?? ''}`;
    const key = `${s.sighting_date}|${s.sighting_time ?? ''}|${where.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Run extraction over all chunks. A chunk that fails (API error, bad JSON)
 * is recorded as a warning and skipped; only total failure should abort the
 * ingest, and that is the caller's call based on `warnings` vs results.
 * @param {Array<{species,speciesBanner,carriedHeader,text}>} chunks
 * @param {import('@anthropic-ai/sdk').default} anthropic
 * @param {string} newsletterDate ISO date of the newsletter
 * @returns {Promise<{ sightings: Array<object>, warnings: string[] }>}
 */
export async function extractSightings(chunks, anthropic, newsletterDate, { onProgress, concurrency = 3, sections = [] } = {}) {
  // Header-sections by ordinal, for assigning each sighting its sequence.
  const byOrdinal = new Map(sections.map((sec) => [sec.ordinal, sec]));
  let unmatched = 0;
  const perChunk = new Array(chunks.length);
  const warnings = [];
  let next = 0;
  let finished = 0;
  let running = 0;

  async function processChunk(i) {
    const chunk = chunks[i];
    const rows = [];
    try {
      // Streamed because the SDK rejects non-streaming requests with a
      // max_tokens this large; finalMessage() gives the same shape back.
      const msg = await anthropic.messages
        .stream({
          model: MODEL,
          max_tokens: 32000,
          system: extractionSystemPrompt(),
          messages: [{ role: 'user', content: extractionUserPrompt(chunk, newsletterDate) }]
        })
        .finalMessage();
      const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      let parsed;
      if (msg.stop_reason === 'max_tokens') {
        parsed = salvageTruncatedArray(text);
        if (!parsed) throw new Error('response truncated at max_tokens, salvage failed');
        warnings.push(`chunk ${i + 1}/${chunks.length} (${chunk.speciesBanner}) truncated at max_tokens; salvaged ${parsed.length} sightings — some may be missing`);
      } else {
        try {
          parsed = parseJsonArray(text);
        } catch (parseErr) {
          parsed = salvageTruncatedArray(text);
          if (!parsed) throw parseErr;
          warnings.push(`chunk ${i + 1}/${chunks.length} (${chunk.speciesBanner}) returned malformed JSON; salvaged ${parsed.length} sightings`);
        }
      }
      for (const raw of parsed) {
        const s = normalizeSighting(raw, chunk, warnings);
        if (s) rows.push(s);
      }
      if (byOrdinal.size) unmatched += assignSections(rows, chunk, byOrdinal);
    } catch (err) {
      warnings.push(`chunk ${i + 1}/${chunks.length} (${chunk.speciesBanner}) failed: ${err.message}`);
    }
    perChunk[i] = rows;
  }

  async function worker() {
    while (next < chunks.length) {
      const i = next++;
      running++;
      await processChunk(i);
      running--;
      onProgress?.(++finished, chunks.length, perChunk.filter(Boolean).flat().length);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker())
  );

  // Dedupe: a mislabelled species repeats once per sighting, which would
  // otherwise flood the 2000-char error_message with identical lines.
  if (unmatched) {
    warnings.push(`${unmatched} sighting(s) could not be matched to a newsletter header and have no sequence`);
  }
  return { sightings: dedupeSightings(perChunk.flat()), warnings: [...new Set(warnings)] };
}
