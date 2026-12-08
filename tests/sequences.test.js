import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { assignSection, assignSections, sequenceRows } from '../lib/sequences.js';
import { preprocessNewsletter } from '../lib/preprocess.js';

const sec = (ordinal, raw, text) => ({
  ordinal,
  header: raw ? { raw, waterBody: 'Puget Sound', podGroup: 'J Pod' } : null,
  species: 'southern_resident',
  date: '2026-11-28',
  intro: null,
  text
});
const A = sec(0, 'Sat, Nov 28 - Puget Sound (J Pod)',
  'Sat, Nov 28 - Puget Sound (J Pod)\n15:58 - Viewing from Ebey’s Landing. They’re pushing northwest as they go.');
const B = sec(1, 'Sat, Nov 28 - San Juan Islands (J Pod)',
  'Sat, Nov 28 - San Juan Islands (J Pod)\n09:10 - Passing Lime Kiln northbound, spread out.');
const byOrdinal = new Map([[0, A], [1, B]]);
const chunk = { sections: [0, 1] };

describe('assignSection', () => {
  it('finds the section holding the excerpt', () => {
    expect(assignSection({ raw_excerpt: '09:10 - Passing Lime Kiln northbound, spread out.' }, chunk, byOrdinal)).toBe(1);
  });

  it('tolerates whitespace differences in the excerpt', () => {
    expect(assignSection({ raw_excerpt: '15:58 -  Viewing from Ebey’s Landing.\nThey’re pushing' }, chunk, byOrdinal)).toBe(0);
  });

  it('falls back to the header the model claims', () => {
    expect(assignSection({ raw_excerpt: 'paraphrased, not in the text at all', header: 'Sat, Nov 28 - San Juan Islands (J Pod)' }, chunk, byOrdinal)).toBe(1);
  });

  it('refuses a header that is not in this chunk', () => {
    expect(assignSection({ raw_excerpt: null, header: 'Sun, Nov 29 - Haro Strait (K Pod)' }, chunk, byOrdinal)).toBeNull();
  });

  it('uses the only section when a chunk has one', () => {
    expect(assignSection({ raw_excerpt: null, header: null }, { sections: [0] }, byOrdinal)).toBe(0);
  });
});

describe('assignSections / sequenceRows', () => {
  it('writes one sequence per used header, none for headerless preamble', () => {
    const pre = sec(2, null, 'Some preamble with a report: 10:00 - off Alki Point heading south');
    const map = new Map([...byOrdinal, [2, pre]]);
    const sightings = [
      { raw_excerpt: '15:58 - Viewing from Ebey’s Landing.' },
      { raw_excerpt: '10:00 - off Alki Point heading south' }
    ];
    expect(assignSections(sightings, { sections: [0, 1, 2] }, map)).toBe(0);
    expect(sightings.map((s) => s.section_ordinal)).toEqual([0, null]);
    expect(sequenceRows([A, B, pre], sightings).map((r) => r.header_raw)).toEqual([A.header.raw]);
  });
});

describe('against a real newsletter', () => {
  const r = preprocessNewsletter(readFileSync(
    new URL('../docs/sightings-newsletters/2026-09-30-whale-sighting-report.txt', import.meta.url), 'utf8'));

  it('puts every header-section in some chunk', () => {
    const covered = new Set(r.chunks.flatMap((c) => c.sections));
    expect(covered.size).toBe(r.sections.length);
  });

  it('captures the prose under a header as its intro', () => {
    const jPod = r.sections.find((s) => s.header?.raw === 'Wed, Sep 16 - Admiralty Inlet (J Pod)');
    expect(jPod.intro).toMatch(/^Bush Point\./);
  });
});

describe('sequencePlacementItems', async () => {
  const { sequencePlacementItems } = await import('../lib/geocode.js');
  const row = (t, loc, lat, lng, geo = lat == null ? 'unresolved' : 'ai', seq = 'A') =>
    ({ sighting_time: t, location_raw: loc, lat, lng, geo_method: geo, raw_excerpt: `${t} - ${loc}`, seq });

  it('gives an unresolved report its placed neighbours, in time order', () => {
    const rows = [
      row('16:07:00', 'mid channel in front of the lighthouse', null, null),
      row('15:56:00', 'well past Casey lighthouse', 48.16, -122.68),
      row('16:03:00', "Ebey's Landing", 48.19, -122.71),
      row('15:58:00', null, null, null),
      row('09:00:00', 'Lime Kiln', 48.51, -123.15, 'ai', 'B')
    ];
    const { items } = sequencePlacementItems(rows, (s) => s.seq, (k) => `header ${k}`);
    expect(items.map((i) => i.time)).toEqual(['15:58', '16:07']);
    expect(items[0]).toMatchObject({ report: null, header: 'header A' });
    expect(items[0].before.map((n) => n.time)).toEqual(['15:56']);
    expect(items[0].after.map((n) => n.time)).toEqual(['16:03']);
    expect(items[1].before.map((n) => n.time)).toEqual(['15:56', '16:03']);
  });

  it('skips sequences with nothing placed and rows with no sequence', () => {
    const rows = [row('10:00:00', 'x', null, null, 'unresolved', 'C'), row('11:00:00', 'y', null, null, 'unresolved', null)];
    expect(sequencePlacementItems(rows, (s) => s.seq, () => '').items).toEqual([]);
  });
});
