// Organizations that may be credited on the public map, in place of the
// reporter's name (see the PRIVACY note in netlify/functions/get-sightings.mjs).
//
// An allowlist, deliberately: "whatever follows the comma" would also publish
// sole-trader credits that are a person by another name ("Greg Moore Nature
// Photography", "Captains Barbara & David Howitt, All Aboard Sailing"). Only
// names listed here ever leave the database. Anything else falls back to
// Orca Network, whose newsletter every report comes through.
//
// `pattern` is a Postgres ARE (case-insensitive), matched against
// sightings.reporter. \m and \M are Postgres word boundaries.
export const SOURCE_ORGS = [
  { name: 'Orcasound', pattern: 'orcasound' },
  { name: 'Orca Behavior Institute', pattern: 'orca behavior institute' },
  { name: 'Center for Whale Research', pattern: 'center for whale research' },
  { name: 'Orca Conservancy', pattern: 'orca conservancy' },
  { name: 'Puget Sound Express', pattern: '\\mPSE\\M|puget sound express' },
  { name: 'Washington State Ferries', pattern: '\\mWSF\\M|washington state ferries' },
  { name: 'Sound Action', pattern: 'sound action' },
  { name: 'Whale Scout', pattern: 'whale scout' },
  { name: 'Our Wild Puget Sound', pattern: 'our wild puget sound' },
  { name: 'Victoria Clipper', pattern: 'victoria clipper' },
  { name: "Maya's Legacy", pattern: "maya['’]?s legacy" },
  // Last: a volunteer's "Jane Doe, Orca Network / Orcasound" credits the
  // more specific source above.
  { name: 'Orca Network', pattern: 'orca network' }
];

export const DEFAULT_SOURCE_ORG = 'Orca Network';

// Bound as a text[] parameter. The query returns the 1-based index of the
// first pattern the reporter matches: an integer, never text from the row, so
// nothing but an allowlisted name can reach a public caller.
export const SOURCE_ORG_PATTERNS = SOURCE_ORGS.map((o) => o.pattern);

export function sourceOrgName(index) {
  return SOURCE_ORGS[index - 1]?.name ?? DEFAULT_SOURCE_ORG;
}
