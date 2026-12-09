// Animal counts (migration 009): what the model returns, and what the map says.
//
// Two functions, one invariant between them: count_max null means the report
// was open-ended ("6+"), so src/format.js is entitled to publish "6+". Every
// other shape has to be repaired before it gets there.
import { describe, it, expect } from 'vitest';
import { normalizeCount } from '../lib/extract.js';
import { countText } from '../src/format.js';

/** What a reader ends up seeing, which is the only thing that matters here. */
const shown = (raw) => countText(normalizeCount(raw));

describe('normalizeCount', () => {
  it('keeps an exact count exact', () => {
    expect(normalizeCount({ count: 4, count_max: 4, count_text: '4' }))
      .toEqual({ count: 4, count_max: 4, count_text: '4' });
  });

  it('restores a missing high end when the words are just the number', () => {
    expect(normalizeCount({ count: 4, count_max: null, count_text: '4' }))
      .toMatchObject({ count: 4, count_max: 4 });
    expect(normalizeCount({ count: 12, count_max: null, count_text: ' 12 ' }))
      .toMatchObject({ count: 12, count_max: 12 });
  });

  it('leaves an open-ended count open', () => {
    expect(normalizeCount({ count: 10, count_max: null, count_text: 'at least 10' }))
      .toMatchObject({ count: 10, count_max: null });
    expect(normalizeCount({ count: 6, count_max: null, count_text: '6+' }))
      .toMatchObject({ count: 6, count_max: null });
    expect(normalizeCount({ count: 12, count_max: null, count_text: '12 or more?' }))
      .toMatchObject({ count: 12, count_max: null });
  });

  it('keeps a range, and unswaps a reversed one', () => {
    expect(normalizeCount({ count: 5, count_max: 7, count_text: '5 to 7' }))
      .toMatchObject({ count: 5, count_max: 7 });
    expect(normalizeCount({ count: 7, count_max: 5, count_text: '5 to 7' }))
      .toMatchObject({ count: 5, count_max: 7 });
  });

  it('fills a missing low end from the high end', () => {
    expect(normalizeCount({ count: null, count_max: 3, count_text: '3' }))
      .toMatchObject({ count: 3, count_max: 3 });
  });

  it('drops junk: no number, a negative, a non-number', () => {
    expect(normalizeCount({ count: null, count_max: null, count_text: 'several' }))
      .toEqual({ count: null, count_max: null, count_text: null });
    expect(normalizeCount({ count: -2, count_max: null, count_text: '-2' }))
      .toEqual({ count: null, count_max: null, count_text: null });
    expect(normalizeCount({ count: 'four', count_max: null, count_text: 'four' }))
      .toEqual({ count: null, count_max: null, count_text: null });
  });
});

describe('countText', () => {
  it('says what the report said', () => {
    expect(shown({ count: 4, count_max: 4, count_text: '4' })).toBe('4');
    expect(shown({ count: 5, count_max: 7, count_text: '5 to 7' })).toBe('5–7');
    expect(shown({ count: 2, count_max: 2, count_text: 'a pair' })).toBe('2');
    expect(shown({ count: null, count_max: null, count_text: null })).toBe('');
  });

  it('keeps an open end in the words it was reported in', () => {
    expect(shown({ count: 10, count_max: null, count_text: 'at least 10' })).toBe('at least 10');
    expect(shown({ count: 12, count_max: null, count_text: '12 or more?' })).toBe('12 or more?');
    expect(shown({ count: 6, count_max: null, count_text: '6+' })).toBe('6+');
  });

  it('never invents an open end from a bare number', () => {
    expect(shown({ count: 4, count_max: null, count_text: '4' })).toBe('4');
  });

  it('shows a pre-009 row, which has neither high end nor words, plainly', () => {
    expect(countText({ count: 3, count_max: null, count_text: null })).toBe('3');
  });

  it('tolerates a missing sighting', () => {
    expect(countText(null)).toBe('');
    expect(countText({})).toBe('');
  });
});
