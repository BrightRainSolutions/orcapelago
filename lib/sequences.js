// Sighting sequences (migration 009): which newsletter header a sighting sat
// under. Pure functions, no API or database — tests/sequences.test.js.
//
// A chunk sent to extraction usually packs several header-sections together,
// so "which chunk" does not answer "which header". Three ways to find out, in
// order of how much they can be trusted:
//
//   1. the excerpt   raw_excerpt is the report's own lines, verbatim, and
//                    lives in exactly one section's text. Mechanical, so it
//                    wins when it is unambiguous.
//   2. the header    the model copies the header line it read the report
//                    under. Accepted only if it is one of THIS chunk's
//                    headers — a model cannot invent a sequence.
//   3. the chunk     a chunk holding a single section (or a continuation of
//                    one) leaves no choice.
//
// Anything else gets no sequence and is counted in a warning. That is the
// brittle edge of depending on newsletter structure, so it is reported rather
// than guessed.

const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Excerpt probe: long enough to be distinctive, short enough to survive the
 *  model trimming the end of an excerpt. */
const PROBE_CHARS = 60;

/**
 * @param {{raw_excerpt?: string|null, header?: string|null}} sighting
 * @param {{sections: number[]}} chunk
 * @param {Map<number, {ordinal: number, header: object|null, text: string}>} byOrdinal
 * @returns {number|null} the section ordinal, or null
 */
export function assignSection(sighting, chunk, byOrdinal) {
  const candidates = (chunk.sections ?? []).map((o) => byOrdinal.get(o)).filter(Boolean);
  if (!candidates.length) return null;

  const probe = squash(sighting.raw_excerpt).slice(0, PROBE_CHARS);
  if (probe.length >= 20) {
    const hits = candidates.filter((c) => squash(c.text).includes(probe));
    if (hits.length === 1) return hits[0].ordinal;
  }

  const claimed = squash(sighting.header);
  if (claimed) {
    const hits = candidates.filter((c) => c.header && squash(c.header.raw) === claimed);
    if (hits.length === 1) return hits[0].ordinal;
  }

  if (candidates.length === 1) return candidates[0].ordinal;
  return null;
}

/**
 * Attach `section_ordinal` to each sighting of one chunk.
 * Headerless sections (preamble before a species section's first header) are
 * not sequences, so a sighting matched to one gets null.
 */
export function assignSections(sightings, chunk, byOrdinal) {
  let unmatched = 0;
  for (const s of sightings) {
    const ord = assignSection(s, chunk, byOrdinal);
    s.section_ordinal = ord !== null && byOrdinal.get(ord)?.header ? ord : null;
    if (ord === null) unmatched++;
  }
  return unmatched;
}

/**
 * The sequence rows to write for one newsletter: header-sections that ended up
 * with at least one sighting.
 */
export function sequenceRows(sections, sightings) {
  const used = new Set(sightings.map((s) => s.section_ordinal).filter((o) => o !== null && o !== undefined));
  return sections
    .filter((sec) => sec.header && used.has(sec.ordinal))
    .map((sec) => ({
      ordinal: sec.ordinal,
      species: sec.species,
      header_raw: sec.header.raw,
      sighting_date: sec.date,
      water_body: sec.header.waterBody,
      pod_or_group: sec.header.podGroup,
      intro: sec.intro
    }));
}
