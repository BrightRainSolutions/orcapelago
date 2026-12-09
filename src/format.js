// Display formatting shared by the map and table views.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "2026-08-03" → "Aug 3".
 *
 * Parsed by splitting the string rather than via `new Date(iso)`: that
 * constructor treats a bare date as UTC midnight, so `toLocaleDateString()`
 * renders it as the PREVIOUS day everywhere west of Greenwich — including the
 * Salish Sea. Sighting dates are calendar dates with no time zone; keep them
 * that way.
 */
export function shortDate(iso) {
  if (!iso) return '';
  const [, m, d] = iso.split('-').map(Number);
  return MONTHS[m - 1] ? `${MONTHS[m - 1]} ${d}` : iso;
}

/** "2026-06-04", "2026-08-03" → "Jun 4 – Aug 3" */
export function rangeText(from, to) {
  if (!from || !to) return '';
  return from === to ? shortDate(from) : `${shortDate(from)} – ${shortDate(to)}`;
}

/**
 * A report's own animal count as one label: "4", "5–7", "at least 10".
 *
 * The single method that reads a count, for the map popup and the table both.
 * Three fields go in: `count` is the low end, `count_max` the high end (null
 * when the report was open-ended), `count_text` the reporter's own words.
 *
 * The numbers are used wherever they can carry the claim, because they are
 * compact and comparable. They cannot carry an open end: "at least 10" and
 * "12 or more?" are different statements, and both collapse to "10+" / "12+"
 * — which reads as a precise floor the reporter never committed to. So an
 * open-ended count is shown in the words it was reported in.
 *
 * Rows from before count_max existed (migration 009) have neither high end
 * nor words. Their single number is exactly what the report said, so it is
 * shown plainly rather than as "4+".
 */
export function countText(s) {
  if (s?.count == null) return '';
  const { count: lo, count_max: hi, count_text: text } = s;
  if (hi != null) return hi === lo ? String(lo) : `${lo}–${hi}`;
  return text?.trim() || String(lo);
}
