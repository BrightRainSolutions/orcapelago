import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Domain rules for placing a sighting, kept as markdown in docs/ so it can be
 * read and edited as prose rather than as a string literal.
 *
 * Measured over five A/B trials of 50 real location strings: adding it raised
 * the share of estimates landing in marine water from 55.6% to 62.8%, and
 * narrowed the spread from 47-63% to 60-65%. Almost all of the gain is in NOT
 * re-breaking strings that were already placed correctly (52% -> 68%); it
 * barely moves the genuinely hard ones (53% -> 55%). It buys consistency,
 * not skill.
 *
 * Read at module load. If the file is missing — a deployed function bundle
 * that did not include it — geocoding degrades to the shorter prompt with a
 * warning rather than failing.
 */
function loadDomainDoc() {
  try {
    return readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'geocoding-domain.md'),
      'utf8'
    );
  } catch {
    console.warn('[orcapelago] geocoding-domain.md not found — using the short prompt');
    return null;
  }
}
const SEP = String.fromCharCode(10, 10);
const GEOCODING_DOMAIN = loadDomainDoc();


// Prompt templates for extraction and geocoding (spec §6).

/**
 * Extraction runs on Sonnet: it is bulk transcription, not judgement. The work
 * is reading a report and emitting the fields it states, and 163K output
 * tokens of it per big issue — the cheapest model that does it accurately wins.
 */
export const MODEL = 'claude-sonnet-4-6';

/**
 * Geocoding runs on Opus: it is the only stage that reasons.
 *
 * Placing "between McNeil and Anderson Islands, west of the ferry lane" means
 * holding several anchors, a compass offset and a channel's shape at once, and
 * it is where the corpus loses its accuracy — not extraction, which has been
 * near-perfect from the start.
 *
 * Opus 5.5 thinks on every request and cannot be told not to, so its output
 * tokens (thinking included, billed at $20/MTok) are the whole cost question
 * here. Measure before assuming the per-string rate carries over from Sonnet.
 */
export const GEOCODING_MODEL = 'claude-opus-5-5';

/**
 * Extraction system prompt. The user message carries one newsletter chunk
 * plus inherited context; the model returns a strict JSON array.
 */
export function extractionSystemPrompt() {
  return `You extract whale sightings from Orca Network newsletter text (Salish Sea, WA/BC).
You receive one section of a newsletter plus its inherited context: the species
section banner it came from, the newsletter's publication date, and (when the
text is a continuation) the date/location header it falls under.

Newsletter structure:
- Date/location headers look like "Thu, Jul 9 - Puget Sound (T65A5)": day+date,
  general water body, and often pod/matriline or individual IDs in parentheses.
  Everything below a header inherits its date, water body, and pod/group until
  the next header, unless a report overrides them.
- Reports are separated by lone "-" lines. Three kinds:
  1. Timestamped narrative reports: "HH:MM - text" with a reporter name on a
     nearby line. One reporter block may contain several timestamps — each
     timestamped update is its own sighting (report_kind
     "timestamped").
  2. Form submissions with labeled fields (Name, Date & Time of Sighting,
     Location, Coordinates, Whale Type, Number & Behavior...) — one sighting
     each (report_kind "form_submission").
  3. Photo captions / relay notes — looser prose; extract when a date and a
     location are recoverable (report_kind "header_summary").

Rules:
- One sighting per timestamped report; one per form submission.
- sighting_date: inherit from the section header, formatted YYYY-MM-DD using
  the newsletter date's year. sighting_time: 24h "HH:MM" or null.
- species: one of southern_resident | northern_resident | biggs | gray |
  humpback | minke | unidentified_orca | unidentified_baleen | other. Default
  to the section's species unless the report clearly says otherwise (e.g. a
  minke report inside the humpback section). Northern Residents are the
  A/B/C/D/G/H/I/R clan pods (e.g. A42s, I15s) reported mainly in northern
  Georgia Strait and Johnstone Strait; do not confuse them with Southern
  Residents (J/K/L pods). species_raw: the text's own wording when present.
- pod_or_group: e.g. "T65A5", "T34s & T37s" — from the header or the report.
- individual_ids: explicit IDs only, e.g. ["T99C","CRC53","CRC-19313"].
- header: the date/location header line this report sits under, copied
  exactly as it appears ("Sat, Nov 28 - Puget Sound (J Pod)"); for a
  continuation, the header given above. null if the report is under no header.
- count, count_max, count_text: how many animals THIS report says it saw.
  count is the low end, count_max the high end, count_text the report's own
  words for the number, verbatim. "4" -> 4, 4, "4". "5 to 7" -> 5, 7,
  "5 to 7". "at least 10" -> 10, null, "at least 10". "12 or more?" -> 12,
  null, "12 or more?". "6+" -> 6, null, "6+". "a pair" -> 2, 2, "a pair".
  All three null when no number is stated. Never infer a count from the pod
  name, and never add up counts from different reports.
- direction: as written ("northbound", "SE"), null when absent.
- behaviors: short tags from the text, e.g. ["traveling","breaching",
  "feeding","milling","hunting","tail slapping","surface active"].
- detection_methods: how the whales were detected, zero or more of exactly:
  "visual" (seen directly — from shore, boat, or ferry), "hydrophone" (heard
  on a hydrophone; note the location then describes the sensor, not the
  animal), "webcam" (spotted on a remote camera feed). "Heard on the Lime
  Kiln hydrophone and seen on the webcam" is ["hydrophone","webcam"]. Use []
  when the text does not say how.
- location_raw: the exact location text from the report, verbatim. A
  timestamped report or form submission UNDER A HEADER that describes the
  animals but names no place of its own ("16:30 - Still going nowhere in a
  hurry", "same spot, now milling") is still a sighting: extract it with
  location_raw null. Its position comes from the reports around it. Do not
  turn photo captions, photo credits, or link lines into sightings this way,
  and skip location-less text that is under no header.
- gps: {"lat":..,"lng":..} when coordinates appear in the report in any
  format, else null.
- summary: one factual sentence. raw_excerpt: the report's source lines
  verbatim, trimmed to 400 characters. reporter: the name line/credit when
  present, else null.
- Do not invent locations, times, counts, or IDs. Use null for anything you
  cannot support.
- Return ONLY a JSON array, no prose, no code fences. Objects have exactly
  these keys: header, sighting_date, sighting_time, species, species_raw,
  pod_or_group, individual_ids, count, count_max, count_text, direction,
  behaviors, detection_methods, location_raw, gps, summary, raw_excerpt,
  reporter, report_kind.
  Return [] if the section contains no extractable sightings.`;
}

/** @param {{speciesBanner: string, carriedHeader: string|null, text: string}} chunk */
export function extractionUserPrompt(chunk, newsletterDate) {
  const parts = [
    `Newsletter publication date: ${newsletterDate}`,
    `Species section: ${chunk.speciesBanner}`
  ];
  if (chunk.carriedHeader) {
    parts.push(`This text is a continuation under the header: ${chunk.carriedHeader}`);
  }
  parts.push('', 'Newsletter section text:', chunk.text);
  return parts.join('\n');
}

export function geocodingSystemPrompt() {
  const base = `You are an expert on Salish Sea marine geography (Puget Sound, San Juan
Islands, Gulf Islands, Hood Canal, and connecting waters), including named
points, passages, parks, ferry routes, and informal landmarks used by
whale watchers. For each location description below, return your best
coordinate estimate ON THE WATER adjacent to the named feature.

Each item may carry an "anchors" list: authoritative coordinates (verified
places and USGS GNIS) for landmarks named in THAT description. They are
matched to the description, not to the batch — treat them as given facts.
Anchor on them and compute the described offset, rather than recalling the
landmark's position from memory: "half a mile north of Protection Island"
means half a mile north of the supplied Protection Island coordinate, and
"mid-channel between Alki Beach and Blake Island" means the midpoint of the
two supplied coordinates. An anchor marked "verified place" has been checked
by a person and outranks a federal entry of similar name.

An anchor tells you where a NAME is, not where the animal was. The offset,
the vantage-point rule and the on-the-water rule all still apply: a park or
marina anchor is where the observer stood. Items with no anchors are
resolved from your own knowledge as before.

Return ONLY a JSON array, no prose, no code fences:
[{"input":..,"resolved_name":..,"lat":..,"lng":..,"confidence":"high"|"medium"|"low"|"none","reasoning":..}]
Return one object per item, with "input" copied exactly from that item's
"input" string — not the whole item. Use confidence "none" with null lat/lng
when unresolvable.

Start the reply with "[". No prose before the array or between objects. Any
offset arithmetic goes inside the object it applies to.`;
  // Base rules, then the domain document, then worked examples.
  return [base, GEOCODING_DOMAIN].filter(Boolean).join(SEP);
}

/**
 * One geocoding request: each location paired with ITS OWN anchors.
 *
 * This used to be a shared glossary — up to 40 landmark lines at the top, then
 * a flat array of 60 strings — leaving the model to work out for itself which
 * coordinate belonged to which description. Two things were wrong with that.
 *
 * The cap was a batch-level budget, so a batch's long names crowded out its
 * short ones: 23.9% of strings got no anchor at all despite one existing in the
 * pool, and the losers were short common names like Langley and Clinton — the
 * ones that recur most. And even when the right anchor was in the header,
 * nothing said which of the 60 descriptions it belonged to.
 *
 * Pairing costs almost nothing. The same names repeat across a batch, but
 * duplicating a few dozen short JSON objects inside one payload is a few
 * hundred tokens — and it removes the cap, the name-length ordering, and the
 * ambiguity in a single change.
 *
 * @param {{input: string, anchors?: Array<{name: string, feature_class: string,
 *   county?: string, lat: number, lng: number}>}[]} items
 */
export function geocodingUserPrompt(items) {
  const payload = items.map((it) => {
    const row = { input: it.input };
    if (it.anchors?.length) {
      row.anchors = it.anchors.map((a) => ({
        name: a.name,
        type: a.feature_class,
        ...(a.county ? { county: a.county } : {}),
        lat: a.lat,
        lng: a.lng
      }));
    }
    return row;
  });
  return [
    'Locations to place. Where "anchors" is present, those coordinates are',
    'authoritative for the names in that description: compute the described',
    'offset from them rather than recalling the position yourself.',
    '',
    JSON.stringify(payload, null, 2)
  ].join('\n');
}

/**
 * Placing a report from its sequence (migration 009).
 *
 * The first pass places each location string alone, which is right for
 * "off Point No Point" and hopeless for "in front of the lighthouse", "same
 * spot" or a report that names no place at all. Those only mean something
 * beside the reports around them. This pass runs only on what the first pass
 * left unresolved, and its answers always go to human review.
 */
export function sequencePlacementSystemPrompt() {
  return [
    geocodingSystemPrompt(),
    `PLACING FROM A SEQUENCE

Each item below is one report from a running encounter: one newsletter header
(date, water body, pod) and the reports filed under it. The item's own text
could not be placed on its own. You are given the reports before and after it,
with their times and the positions already assigned to them.

- Resolve relative references against the neighbours: "the lighthouse" in a
  sequence whose neighbours are at Fort Casey is Admiralty Head Lighthouse;
  "same spot", "still there", "now more mid channel" start from the nearest
  neighbour in time.
- A report with no location at all ("report": null) is placed between its
  neighbours in proportion to time, nudged by any direction of travel stated.
- Whales in these encounters travel roughly 5 to 10 km/h. A position that
  implies much faster movement from its neighbours is probably wrong.
- Neighbour positions are estimates too, and often where the OBSERVER stood.
  Use them as context, not as gospel. Stay on the water.
- If nothing in the item or its neighbours supports a position, return
  confidence "none" with null lat/lng rather than guessing.`
  ].join(SEP);
}

/**
 * @param {{input: string, header: string, time: string|null, report: string|null,
 *   excerpt: string|null, before: object[], after: object[]}[]} items
 */
export function sequencePlacementUserPrompt(items) {
  return [
    'Reports to place from their sequence. "input" is an id: copy it back exactly.',
    '',
    JSON.stringify(items, null, 2)
  ].join('\n');
}
